from __future__ import annotations

import hashlib
import hmac
import json

from vox_contracts import WebhookEnvelope


def sign_webhook_payload(payload: bytes, secret: str) -> str:
    """Compute HMAC-SHA256 hex digest for a raw webhook payload."""
    return hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()


def verify_webhook_signature(payload: bytes, signature: str, secret: str) -> bool:
    """Constant-time verification for HMAC-SHA256 webhook signatures."""
    expected = sign_webhook_payload(payload, secret)
    provided = signature.removeprefix("sha256=").strip()
    return hmac.compare_digest(expected, provided)


def parse_webhook_envelope(
    raw: bytes,
    signature: str | None = None,
    secret: str | None = None,
) -> WebhookEnvelope:
    """Optionally verify HMAC signature and validate the incoming WebhookEnvelope."""
    if secret is not None:
        if not signature or not verify_webhook_signature(raw, signature, secret):
            raise ValueError("Invalid webhook signature")
    data = json.loads(raw.decode("utf-8"))
    return WebhookEnvelope.model_validate(data)
