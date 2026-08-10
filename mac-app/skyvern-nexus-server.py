#!/usr/bin/env python3
"""Pinned loopback-only Skyvern ASGI wrapper with mandatory Nexus action interception."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import importlib.metadata
import inspect
import json
import os
import re
import signal
import threading
import time
import urllib.request
from typing import Any

import uvicorn


PINNED_ACTION_HANDLER_SHA256 = "4e94158bff0105781bc7672ae8f5d649c1319806021d86edc6d0b272c0c0ece4"
ACTION_INTERCEPTOR_ACTIVE = False


def _safe_url(value: str | None) -> str:
    if not value:
        return ""
    return value.split("?", 1)[0].split("#", 1)[0][:2048]


_OPAQUE_VALUE_REF = re.compile(r"^(?:FactRef|CredentialRef)(?:\([A-Za-z0-9_.:-]{1,240}\)|:[A-Za-z0-9_.:-]{1,240})$")


def _opaque_value_ref(action: Any) -> str:
    candidates: list[Any] = [getattr(action, "text", None)]
    option = getattr(action, "option", None)
    if option is not None:
        candidates.extend([getattr(option, "value", None), getattr(option, "label", None)])
    for candidate in candidates:
        value = str(candidate or "").strip()
        if _OPAQUE_VALUE_REF.fullmatch(value):
            return value
    return ""


def _post_proposal(payload: dict[str, Any]) -> str:
    broker_url = os.environ["NEXUS_SKYVERN_ACTION_BROKER_URL"].rstrip("/") + "/v1/authorize"
    request = urllib.request.Request(
        broker_url,
        data=json.dumps(payload, separators=(",", ":")).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {os.environ['NEXUS_SKYVERN_ACTION_BROKER_AUTH']}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=5) as response:
        body = json.loads(response.read(64 * 1024))
    decision = str(body.get("decision", "DENY"))
    return decision if decision in {"ALLOW", "DENY", "HOST_HANDLED"} else "DENY"


async def _element_metadata(page: Any, scraped_page: Any, action: Any) -> dict[str, Any]:
    element_id = getattr(action, "element_id", None)
    if not element_id:
        return {}
    selector = getattr(scraped_page, "id_to_css_dict", {}).get(element_id)
    if not selector:
        return {}
    try:
        return await page.locator(selector).first.evaluate(
            """el => {
              const text = (el.innerText || el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
              const label = [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('placeholder'), text]
                .filter(Boolean).join(' ').slice(0, 500);
              return {
                selector: %s,
                description: label,
                fieldType: [el.tagName, el.getAttribute('type'), el.getAttribute('autocomplete'), el.getAttribute('name')]
                  .filter(Boolean).join(' ').slice(0, 80),
                isFormSubmit: Boolean(el.closest('form') && (
                  (el.tagName === 'BUTTON' && (el.getAttribute('type') || 'submit').toLowerCase() === 'submit') ||
                  (el.tagName === 'INPUT' && ['submit', 'image'].includes((el.getAttribute('type') || '').toLowerCase()))
                )),
              };
            }""" % json.dumps(str(selector)[:500])
        )
    except Exception:
        return {}


def _install_action_interceptor(nonce: str) -> None:
    global ACTION_INTERCEPTOR_ACTIVE
    from skyvern.webeye.actions.handler import ActionHandler
    from skyvern.webeye.actions.responses import ActionFailure

    original = ActionHandler.handle_action
    source_hash = hashlib.sha256(inspect.getsource(original).encode("utf-8")).hexdigest()
    if source_hash != PINNED_ACTION_HANDLER_SHA256:
        raise RuntimeError("NEXUS_SKYVERN_ACTION_HANDLER_INTEGRITY_MISMATCH")

    # Upstream invokes this static method positionally in all agent paths.
    async def guarded_handle_action(scraped_page: Any, task: Any, step: Any, page: Any, action: Any):
        metadata = await _element_metadata(page, scraped_page, action)
        proposal = {
            "nonce": nonce,
            "actionType": str(getattr(action, "action_type", "")),
            "currentUrl": _safe_url(getattr(page, "url", "")),
            "targetUrl": _safe_url(getattr(action, "url", "")),
            "description": metadata.get("description", ""),
            "fieldType": metadata.get("fieldType", ""),
            "isFormSubmit": bool(metadata.get("isFormSubmit", False)),
            "selector": str(metadata.get("selector", ""))[:500],
            "valueRef": _opaque_value_ref(action),
        }
        try:
            decision = await asyncio.to_thread(_post_proposal, proposal)
        except Exception as error:
            return [ActionFailure(RuntimeError(f"NEXUS_ACTION_BROKER_UNAVAILABLE:{type(error).__name__}"))]
        if decision != "ALLOW":
            return [ActionFailure(RuntimeError(f"NEXUS_ACTION_{decision}"))]
        return await original(scraped_page=scraped_page, task=task, step=step, page=page, action=action)

    ActionHandler.handle_action = staticmethod(guarded_handle_action)
    ACTION_INTERCEPTOR_ACTIVE = ActionHandler.handle_action is guarded_handle_action
    if not ACTION_INTERCEPTOR_ACTIVE:
        raise RuntimeError("NEXUS_SKYVERN_ACTION_INTERCEPTOR_NOT_INSTALLED")


class NexusLoopbackGuard:
    def __init__(self, app: Any, nonce: str, auth: str):
        self.app = app
        self.nonce = nonce
        self.auth = auth

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        scope_type = scope.get("type")
        if scope_type == "lifespan":
            await self.app(scope, receive, send)
            return
        client = (scope.get("client") or ("", 0))[0]
        headers = {k.decode("latin1").lower(): v.decode("latin1") for k, v in scope.get("headers", [])}
        authorized = client in {"127.0.0.1", "::1"} and headers.get("x-nexus-adapter-auth") == self.auth
        if not authorized:
            if scope_type == "websocket":
                await send({"type": "websocket.close", "code": 4403, "reason": "forbidden"})
                return
            await send({"type": "http.response.start", "status": 403, "headers": [(b"cache-control", b"no-store")]})
            await send({"type": "http.response.body", "body": b"forbidden"})
            return
        if scope_type != "http":
            await self.app(scope, receive, send)
            return
        if scope.get("path") == "/nexus/health":
            body = json.dumps({
                "status": "ok",
                "pid": os.getpid(),
                "nonce": self.nonce,
                "skyvernVersion": importlib.metadata.version("skyvern"),
                "litellmVersion": importlib.metadata.version("litellm"),
                "actionHandlerHash": PINNED_ACTION_HANDLER_SHA256,
                "actionInterceptorActive": ACTION_INTERCEPTOR_ACTIVE,
            }, separators=(",", ":")).encode("utf-8")
            await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/json"), (b"cache-control", b"no-store")]})
            await send({"type": "http.response.body", "body": body})
            return
        await self.app(scope, receive, send)


def _watch_parent(parent_pid: int) -> None:
    while True:
        time.sleep(2)
        if os.getppid() != parent_pid:
            os.kill(os.getpid(), signal.SIGTERM)
            return
        try:
            os.kill(parent_pid, 0)
        except OSError:
            os.kill(os.getpid(), signal.SIGTERM)
            return


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--nonce", required=True)
    parser.add_argument("--parent-pid", type=int, required=True)
    args = parser.parse_args()
    if not (1024 <= args.port <= 65535):
        raise SystemExit("invalid port")
    adapter_auth = os.environ.get("NEXUS_SKYVERN_ADAPTER_AUTH", "")
    if len(adapter_auth) < 32:
        raise SystemExit("missing adapter auth")
    _install_action_interceptor(args.nonce)
    from skyvern.forge.api_app import create_api_app

    app = NexusLoopbackGuard(create_api_app(), args.nonce, adapter_auth)
    threading.Thread(target=_watch_parent, args=(args.parent_pid,), daemon=True).start()
    uvicorn.run(app, host="127.0.0.1", port=args.port, access_log=False, log_level="warning")


if __name__ == "__main__":
    main()
