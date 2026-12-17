"""Servidor Relay (Puente) por WebSocket para conectar equipos a través de Internet."""

from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import re
import socket
import sys
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from websockets.asyncio.server import Server, ServerConnection, serve
from websockets.datastructures import Headers
from websockets.exceptions import ConnectionClosed
from websockets.http11 import Response

from .config import normalize_session_id
from .crypto import verify_auth_proof

logger = logging.getLogger("winremotedesk.relay")

MAX_FAILED_ATTEMPTS = 5
LOCKOUT_SECONDS = 60.0
MAX_MESSAGE_BYTES = 16 * 1024 * 1024  # 16 MB
MAX_VAULT_BYTES = 512 * 1024  # 512 KB máximo por agenda cifrada
_VAULT_ID_RE = re.compile(r"^[0-9a-fA-F]{16,64}$")

_STATIC_MIME: dict[str, str] = {
    "/": "text/html; charset=utf-8",
    "/index.html": "text/html; charset=utf-8",
    "/app.js": "application/javascript; charset=utf-8",
    "/crypto.js": "application/javascript; charset=utf-8",
    "/sw.js": "application/javascript; charset=utf-8",
    "/manifest.json": "application/manifest+json; charset=utf-8",
    "/icon-192.png": "image/png",
    "/icon-512.png": "image/png",
    "/apple-touch-icon.png": "image/png",
}


def _get_web_console_dir() -> Path:
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        base = Path(getattr(sys, "_MEIPASS")) / "remote_desk" / "web_console"
        if base.exists():
            return base
    return Path(__file__).resolve().parent / "web_console"


@dataclass
class RelaySession:
    session_id: str
    host_ws: ServerConnection
    salt_b64: str
    auth_key_b64: str
    client_ws: ServerConnection | None = None
    awaiting_host_reset: bool = False
    agent_version: str = ""
    cpu_pct: int | None = None
    ram_pct: int | None = None
    disk_pct: int | None = None
    disk_used_pct: int | None = None
    hardware: dict[str, Any] | None = None
    connected_at: float = field(default_factory=time.time)
    failed_attempts: int = 0
    locked_until: float = 0.0
    pending_nonces: dict[ServerConnection, bytes] = field(default_factory=dict)


class RelayServer:
    """Puente WebSocket seguro con verificación desafío-respuesta, paso ciego E2E y bóveda de agenda."""

    def __init__(self, host: str = "0.0.0.0", port: int = 8765, vault_dir: Path | None = None) -> None:
        self.host = host
        self.port = port
        self._sessions: dict[str, RelaySession] = {}
        self._ws_to_role: dict[ServerConnection, tuple[str, str]] = {}
        self._server: Server | None = None
        if vault_dir is not None:
            self._vault_dir = vault_dir
        else:
            env_dir = os.environ.get("VAULT_DIR")
            self._vault_dir = Path(env_dir) if env_dir else (Path(tempfile.gettempdir()) / "ao_remote_vaults")
        self._vault_dir.mkdir(parents=True, exist_ok=True)
        self._vaults: dict[str, dict[str, Any]] = {}
        self._load_persisted_vaults()

    def _load_persisted_vaults(self) -> None:
        try:
            for p in self._vault_dir.glob("*.json"):
                vid = p.stem
                if not _VAULT_ID_RE.match(vid):
                    continue
                data = json.loads(p.read_text(encoding="utf-8"))
                if isinstance(data, dict) and data.get("auth_token") and data.get("ciphertext_b64"):
                    self._vaults[vid] = data
        except Exception:
            pass

    def _persist_vault(self, vault_id: str, record: dict[str, Any]) -> None:
        try:
            self._vault_dir.mkdir(parents=True, exist_ok=True)
            path = self._vault_dir / f"{vault_id}.json"
            path.write_text(json.dumps(record, separators=(",", ":")), encoding="utf-8")
        except OSError:
            pass

    @property
    def active_session_count(self) -> int:
        return len(self._sessions)

    async def start(self) -> None:
        self._server = await serve(
            self._handle_connection,
            self.host,
            self.port,
            max_size=MAX_MESSAGE_BYTES,
            compression=None,
            ping_interval=15,
            ping_timeout=15,
            process_request=self._process_http_request,
        )
        # Actualiza el puerto real si se usó port=0 en pruebas
        if self._server.sockets:
            self.port = int(self._server.sockets[0].getsockname()[1])
        logger.info("Servidor Relay escuchando en ws://%s:%d", self.host, self.port)

    async def stop(self) -> None:
        if self._server is not None:
            self._server.close()
            await self._server.wait_closed()
            self._server = None
        self._sessions.clear()
        self._ws_to_role.clear()

    async def serve_forever(self) -> None:
        await self.start()
        assert self._server is not None
        await self._server.serve_forever()

    async def _process_http_request(
        self,
        connection: ServerConnection,
        request: Any,
    ) -> Response | None:
        """Sirve /health y la Consola PWA para iPhone cuando no es un Upgrade WebSocket."""
        headers = getattr(request, "headers", None)
        upgrade = ""
        if headers is not None:
            try:
                upgrade = str(headers.get("Upgrade", "")).lower()
            except Exception:
                upgrade = ""
        if upgrade == "websocket":
            return None

        raw_path = str(getattr(request, "path", "/"))
        path = raw_path.split("?", 1)[0]

        if path in ("/health", "/healthz"):
            body = json.dumps(
                {"status": "ok", "sessions": len(self._sessions)}
            ).encode("utf-8")
            return Response(
                200,
                "OK",
                Headers([("Content-Type", "application/json")]),
                body,
            )

        mime = _STATIC_MIME.get(path)
        if mime is not None:
            filename = "index.html" if path == "/" else path.lstrip("/")
            file_path = _get_web_console_dir() / filename
            if file_path.is_file():
                try:
                    data = file_path.read_bytes()
                    return Response(
                        200,
                        "OK",
                        Headers(
                            [
                                ("Content-Type", mime),
                                ("Cache-Control", "no-cache"),
                            ]
                        ),
                        data,
                    )
                except OSError:
                    pass
        return None

    async def _send_json(self, ws: ServerConnection, payload: dict[str, Any]) -> None:
        try:
            await ws.send(json.dumps(payload, separators=(",", ":")))
        except ConnectionClosed:
            pass

    async def _handle_connection(self, ws: ServerConnection) -> None:
        # Desactiva algoritmo de Nagle (TCP_NODELAY) para latencia mínima en vídeo y ratón
        try:
            sock = ws.transport.get_extra_info("socket")
            if sock is not None:
                sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except Exception:
            pass
        try:
            async for message in ws:
                if isinstance(message, bytes):
                    await self._forward_binary(ws, message)
                else:
                    await self._handle_control_text(ws, message)
        except ConnectionClosed:
            pass
        except Exception as exc:
            logger.debug("Error en conexión relay: %s", exc)
        finally:
            await self._cleanup_connection(ws)

    async def _forward_binary(self, ws: ServerConnection, data: bytes) -> None:
        mapping = self._ws_to_role.get(ws)
        if not mapping:
            return
        session_id, role = mapping
        session = self._sessions.get(session_id)
        if not session:
            return
        target = session.client_ws if role == "host" else session.host_ws
        if target is None:
            return
        # Tras reemplazar una sesión colgada, descarta paquetes residuales (seq > 1)
        # de la sesión vieja hasta que el Host envíe el nuevo saludo (seq == 1).
        if role == "host" and session.awaiting_host_reset:
            if len(data) >= 8:
                seq = int.from_bytes(data[:8], "big")
                if seq > 1:
                    return
                session.awaiting_host_reset = False
        try:
            await target.send(data)
        except ConnectionClosed:
            pass

    async def _handle_control_text(self, ws: ServerConnection, raw: str) -> None:
        try:
            msg = json.loads(raw)
        except json.JSONDecodeError:
            await self._send_json(ws, {"type": "error", "message": "JSON inválido."})
            return

        msg_type = msg.get("type")

        if msg_type == "register_host":
            await self._on_register_host(ws, msg)
        elif msg_type == "request_challenge":
            await self._on_request_challenge(ws, msg)
        elif msg_type == "authenticate":
            await self._on_authenticate(ws, msg)
        elif msg_type == "disconnect_client":
            await self._on_host_kick_client(ws)
        elif msg_type == "client_disconnect":
            await self._on_client_disconnect(ws)
        elif msg_type == "vault_pull":
            await self._on_vault_pull(ws, msg)
        elif msg_type == "vault_push":
            await self._on_vault_push(ws, msg)
        elif msg_type == "check_presence":
            await self._on_check_presence(ws, msg)
        elif msg_type == "ping":
            mapping = self._ws_to_role.get(ws)
            if mapping and mapping[1] == "host":
                session = self._sessions.get(mapping[0])
                if session is not None:
                    self._apply_host_metrics(session, msg)
                    if "hardware" in msg:
                        self._apply_host_hardware(session, msg)
            await self._send_json(ws, {"type": "pong"})
        else:
            await self._send_json(ws, {"type": "error", "message": f"Comando desconocido: {msg_type}"})

    @staticmethod
    def _apply_host_metrics(session: RelaySession, msg: dict[str, Any]) -> None:
        for key, attr in (
            ("cpu", "cpu_pct"),
            ("ram", "ram_pct"),
            ("disk", "disk_pct"),
            ("disk_used", "disk_used_pct"),
        ):
            raw = msg.get(key)
            if raw is not None:
                try:
                    setattr(session, attr, max(0, min(100, int(raw))))
                except (TypeError, ValueError):
                    pass

    @staticmethod
    def _apply_host_hardware(session: RelaySession, msg: dict[str, Any]) -> None:
        raw_hw = msg.get("hardware")
        if not isinstance(raw_hw, dict):
            return
        clean: dict[str, Any] = {}
        cpu_name = str(raw_hw.get("cpu_name") or "").strip()[:80]
        cpu_short = str(raw_hw.get("cpu_short") or "").strip()[:36]
        if cpu_name:
            clean["cpu_name"] = cpu_name
        if cpu_short:
            clean["cpu_short"] = cpu_short
        for k, hi in (("cores", 512), ("ram_gb", 4096), ("disk_gb", 100000), ("score", 100)):
            if k in raw_hw and raw_hw[k] is not None:
                try:
                    clean[k] = max(0, min(hi, int(raw_hw[k])))
                except (TypeError, ValueError):
                    pass
        os_name = str(raw_hw.get("os_name") or "").strip()[:32]
        if os_name:
            clean["os_name"] = os_name
        if raw_hw.get("os_bits") in (32, 64, "32", "64"):
            clean["os_bits"] = int(raw_hw["os_bits"])
        if isinstance(raw_hw.get("os_activated"), bool):
            clean["os_activated"] = raw_hw["os_activated"]
        if clean:
            session.hardware = clean

    async def _on_check_presence(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        raw_ids = msg.get("session_ids")
        if not isinstance(raw_ids, list):
            await self._send_json(
                ws,
                {
                    "type": "presence_status",
                    "statuses": {},
                    "uptime_seconds": {},
                    "versions": {},
                    "metrics": {},
                    "hardware": {},
                },
            )
            return
        now = time.time()
        statuses: dict[str, str] = {}
        uptime_seconds: dict[str, int] = {}
        versions: dict[str, str] = {}
        metrics: dict[str, dict[str, int]] = {}
        hardware: dict[str, dict[str, Any]] = {}
        for item in raw_ids[:200]:
            sid = normalize_session_id(str(item))
            if not sid:
                continue
            session = self._sessions.get(sid)
            if session is None:
                statuses[sid] = "offline"
            else:
                statuses[sid] = "busy" if session.client_ws is not None else "online"
                uptime_seconds[sid] = max(0, int(now - session.connected_at))
                versions[sid] = session.agent_version
                m_entry: dict[str, int] = {}
                if session.cpu_pct is not None:
                    m_entry["cpu"] = session.cpu_pct
                if session.ram_pct is not None:
                    m_entry["ram"] = session.ram_pct
                if session.disk_pct is not None:
                    m_entry["disk"] = session.disk_pct
                if session.disk_used_pct is not None:
                    m_entry["disk_used"] = session.disk_used_pct
                if m_entry:
                    metrics[sid] = m_entry
                if session.hardware:
                    hardware[sid] = session.hardware
        await self._send_json(
            ws,
            {
                "type": "presence_status",
                "statuses": statuses,
                "uptime_seconds": uptime_seconds,
                "versions": versions,
                "metrics": metrics,
                "hardware": hardware,
            },
        )

    async def _on_vault_pull(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        vault_id = str(msg.get("vault_id", "")).strip()
        auth_token = str(msg.get("auth_token", "")).strip()
        if not _VAULT_ID_RE.match(vault_id) or not auth_token:
            await self._send_json(ws, {"type": "error", "message": "Solicitud de bóveda inválida."})
            return
        now_ms = int(time.time() * 1000)
        record = self._vaults.get(vault_id)
        if record is None:
            await self._send_json(ws, {"type": "vault_data", "exists": False, "server_time": now_ms})
            return
        if not hmac.compare_digest(str(record.get("auth_token", "")), auth_token):
            await self._send_json(ws, {"type": "error", "message": "Clave de sincronización incorrecta."})
            return
        await self._send_json(
            ws,
            {
                "type": "vault_data",
                "exists": True,
                "updated_at": int(record.get("updated_at", 0)),
                "server_time": now_ms,
                "nonce_b64": str(record.get("nonce_b64", "")),
                "ciphertext_b64": str(record.get("ciphertext_b64", "")),
            },
        )

    async def _on_vault_push(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        vault_id = str(msg.get("vault_id", "")).strip()
        auth_token = str(msg.get("auth_token", "")).strip()
        nonce_b64 = str(msg.get("nonce_b64", "")).strip()
        ciphertext_b64 = str(msg.get("ciphertext_b64", "")).strip()
        updated_at = int(msg.get("updated_at", 0) or 0)
        has_base = "base_updated_at" in msg and msg.get("base_updated_at") is not None
        base_updated_at = int(msg.get("base_updated_at", 0) or 0) if has_base else 0

        if not _VAULT_ID_RE.match(vault_id) or not auth_token or not nonce_b64 or not ciphertext_b64:
            await self._send_json(ws, {"type": "error", "message": "Datos de bóveda incompletos."})
            return
        if len(ciphertext_b64) > MAX_VAULT_BYTES:
            await self._send_json(ws, {"type": "error", "message": "La agenda excede el tamaño máximo permitido."})
            return

        now_ms = int(time.time() * 1000)
        existing = self._vaults.get(vault_id)
        existing_ts = 0
        if existing is not None:
            if not hmac.compare_digest(str(existing.get("auth_token", "")), auth_token):
                await self._send_json(ws, {"type": "error", "message": "Clave de sincronización incorrecta."})
                return
            existing_ts = int(existing.get("updated_at", 0) or 0)
            # Control optimista de concurrencia: si otro Maestro o el iPhone guardó mientras tanto,
            # devolvemos la versión más reciente para fusionar sin perder ningún grupo ni equipo.
            if has_base and existing_ts > base_updated_at:
                await self._send_json(
                    ws,
                    {
                        "type": "vault_conflict",
                        "exists": True,
                        "updated_at": existing_ts,
                        "server_time": now_ms,
                        "nonce_b64": str(existing.get("nonce_b64", "")),
                        "ciphertext_b64": str(existing.get("ciphertext_b64", "")),
                    },
                )
                return

        saved_ts = max(now_ms, updated_at, existing_ts + 1)
        record = {
            "auth_token": auth_token,
            "updated_at": saved_ts,
            "nonce_b64": nonce_b64,
            "ciphertext_b64": ciphertext_b64,
        }
        self._vaults[vault_id] = record
        self._persist_vault(vault_id, record)
        await self._send_json(ws, {"type": "vault_saved", "updated_at": saved_ts, "server_time": now_ms})

    async def _on_register_host(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        session_id = normalize_session_id(str(msg.get("session_id", "")))
        salt_b64 = str(msg.get("salt_b64", ""))
        auth_key_b64 = str(msg.get("auth_key_b64", ""))
        agent_version = str(msg.get("agent_version", "") or "").strip()[:32]
        if not session_id or not salt_b64 or not auth_key_b64:
            await self._send_json(ws, {"type": "error", "message": "Datos de registro incompletos."})
            return

        existing = self._sessions.get(session_id)
        if existing is not None and existing.host_ws is not ws:
            # Si el mismo PC legítimo (misma auth_key) reconecta tras corte de red o suspensión,
            # reemplaza el socket zombi anterior en lugar de bloquear la reconexión.
            same_owner = hmac.compare_digest(existing.auth_key_b64, auth_key_b64)
            old_closed = getattr(existing.host_ws, "close_code", None) is not None
            if not same_owner and not old_closed:
                await self._send_json(
                    ws,
                    {"type": "error", "message": "Este ID de sesión ya está en uso."},
                )
                return
            logger.info("Reemplazando sesión anterior/zombi para host %s", session_id)
            old_host = existing.host_ws
            self._ws_to_role.pop(old_host, None)
            if existing.client_ws is not None:
                await self._send_json(
                    existing.client_ws,
                    {"type": "peer_disconnected", "reason": "El equipo remoto se ha reconectado."},
                )
                self._ws_to_role.pop(existing.client_ws, None)
            try:
                await old_host.close()
            except Exception:
                pass
        elif existing is not None and existing.client_ws is not None:
            # Si el mismo host actualiza PIN o vuelve a registrarse en la misma conexión
            await self._send_json(existing.client_ws, {"type": "peer_disconnected", "reason": "Host reiniciado"})
            self._ws_to_role.pop(existing.client_ws, None)

        new_session = RelaySession(
            session_id=session_id,
            host_ws=ws,
            salt_b64=salt_b64,
            auth_key_b64=auth_key_b64,
            agent_version=agent_version,
        )
        self._apply_host_metrics(new_session, msg)
        self._apply_host_hardware(new_session, msg)
        self._sessions[session_id] = new_session
        self._ws_to_role[ws] = (session_id, "host")
        logger.info("Host registrado: %s", session_id)
        await self._send_json(ws, {"type": "registered", "session_id": session_id})

    async def _on_request_challenge(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        session_id = normalize_session_id(str(msg.get("session_id", "")))
        session = self._sessions.get(session_id)
        if session is None:
            await self._send_json(
                ws,
                {"type": "error", "message": "No se encontró ningún PC conectado con ese ID."},
            )
            return

        now = time.monotonic()
        if now < session.locked_until:
            wait_s = int(session.locked_until - now) + 1
            await self._send_json(
                ws,
                {"type": "error", "message": f"Demasiados intentos fallidos. Espera {wait_s} s."},
            )
            return

        nonce = os.urandom(16)
        session.pending_nonces[ws] = nonce
        await self._send_json(
            ws,
            {
                "type": "challenge",
                "session_id": session_id,
                "salt_b64": session.salt_b64,
                "nonce_b64": base64.b64encode(nonce).decode("ascii"),
            },
        )

    async def _on_authenticate(self, ws: ServerConnection, msg: dict[str, Any]) -> None:
        session_id = normalize_session_id(str(msg.get("session_id", "")))
        proof_b64 = str(msg.get("proof_b64", ""))
        session = self._sessions.get(session_id)
        if session is None:
            await self._send_json(ws, {"type": "error", "message": "Sesión no disponible."})
            return

        now = time.monotonic()
        if now < session.locked_until:
            wait_s = int(session.locked_until - now) + 1
            await self._send_json(
                ws,
                {"type": "error", "message": f"Demasiados intentos fallidos. Espera {wait_s} s."},
            )
            return

        nonce = session.pending_nonces.pop(ws, None)
        if nonce is None:
            await self._send_json(ws, {"type": "error", "message": "Desafío expirado. Reintenta."})
            return

        if not verify_auth_proof(session.auth_key_b64, nonce, proof_b64):
            session.failed_attempts += 1
            if session.failed_attempts >= MAX_FAILED_ATTEMPTS:
                session.locked_until = now + LOCKOUT_SECONDS
                session.failed_attempts = 0
                await self._send_json(
                    ws,
                    {"type": "error", "message": f"PIN incorrecto. Bloqueado {int(LOCKOUT_SECONDS)} s."},
                )
            else:
                remaining = MAX_FAILED_ATTEMPTS - session.failed_attempts
                await self._send_json(
                    ws,
                    {"type": "error", "message": f"PIN incorrecto ({remaining} intentos restantes)."},
                )
            return

        session.failed_attempts = 0

        # Si había una sesión de cliente anterior (colgada tras proxy o cambio PC <-> iPhone),
        # como este cliente YA demostró conocer la contraseña, la reemplaza limpiamente al instante.
        replaced_old = False
        if session.client_ws is not None and session.client_ws is not ws:
            replaced_old = True
            old_client = session.client_ws
            session.client_ws = None
            self._ws_to_role.pop(old_client, None)
            logger.info("Reemplazando sesión de cliente anterior/colgada en %s", session_id)
            await self._send_json(
                old_client,
                {"type": "peer_disconnected", "reason": "Sesión reemplazada por una nueva conexión."},
            )
            try:
                await old_client.close()
            except Exception:
                pass
            await self._send_json(
                session.host_ws,
                {"type": "peer_disconnected", "reason": "Reconexión de cliente."},
            )
            # Drena cualquier paquete residual (incl. seq=1) de la sesión anterior mientras client_ws es None
            await asyncio.sleep(0.18)

        # Verifica primero que el Host siga vivo enviándole 'paired' antes de confirmar al Cliente
        session.awaiting_host_reset = True
        try:
            await session.host_ws.send(
                json.dumps({"type": "paired", "role": "host", "session_id": session_id}, separators=(",", ":"))
            )
        except Exception:
            session.awaiting_host_reset = False
            logger.info("Host %s no respondió al emparejar (socket zombi limpiado)", session_id)
            await self._cleanup_connection(session.host_ws)
            await self._send_json(
                ws,
                {"type": "error", "message": "El equipo remoto se desconectó. Espera unos segundos y reintenta."},
            )
            return

        session.client_ws = ws
        self._ws_to_role[ws] = (session_id, "client")
        logger.info("Cliente emparejado con sesión %s (reemplazo=%s)", session_id, replaced_old)

        await self._send_json(ws, {"type": "paired", "role": "client", "session_id": session_id})

    async def _on_client_disconnect(self, ws: ServerConnection) -> None:
        """Libera la sesión del cliente de inmediato al pulsar Desconectar/Salir (sin esperar al proxy)."""
        mapping = self._ws_to_role.get(ws)
        if not mapping or mapping[1] != "client":
            return
        session_id = mapping[0]
        self._ws_to_role.pop(ws, None)
        session = self._sessions.get(session_id)
        if session and session.client_ws is ws:
            session.client_ws = None
            logger.info("Cliente cerró sesión limpiamente en %s", session_id)
            await self._send_json(
                session.host_ws,
                {"type": "peer_disconnected", "reason": "El cliente cerró la sesión."},
            )

    async def _on_host_kick_client(self, ws: ServerConnection) -> None:
        mapping = self._ws_to_role.get(ws)
        if not mapping or mapping[1] != "host":
            return
        session = self._sessions.get(mapping[0])
        if session and session.client_ws is not None:
            client = session.client_ws
            session.client_ws = None
            self._ws_to_role.pop(client, None)
            await self._send_json(client, {"type": "peer_disconnected", "reason": "El host cerró la sesión."})
            try:
                await client.close()
            except Exception:
                pass

    async def _cleanup_connection(self, ws: ServerConnection) -> None:
        # Limpia cualquier desafío pendiente
        for session in self._sessions.values():
            session.pending_nonces.pop(ws, None)

        mapping = self._ws_to_role.pop(ws, None)
        if not mapping:
            return
        session_id, role = mapping
        session = self._sessions.get(session_id)
        if not session:
            return

        if role == "host":
            self._sessions.pop(session_id, None)
            logger.info("Host desconectado: %s", session_id)
            if session.client_ws is not None:
                client = session.client_ws
                self._ws_to_role.pop(client, None)
                await self._send_json(client, {"type": "peer_disconnected", "reason": "El equipo remoto se desconectó."})
                try:
                    await client.close()
                except Exception:
                    pass
        elif role == "client":
            if session.client_ws is ws:
                session.client_ws = None
                logger.info("Cliente desconectado de sesión %s", session_id)
                await self._send_json(
                    session.host_ws,
                    {"type": "peer_disconnected", "reason": "El cliente se desconectó."},
                )
