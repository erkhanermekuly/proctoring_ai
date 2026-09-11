"""LTI 1.3 (Moodle/LMS, ТЗ §19): OIDC login init, проверка launch id_token через JWKS платформы, JWKS инструмента."""

from __future__ import annotations

import time
from typing import Any
from urllib.parse import urlencode

import jwt
from jwt.algorithms import RSAAlgorithm

from .base import AdapterError, LmsProvider

CLAIM = "https://purl.imsglobal.org/spec/lti/claim/"
MESSAGE_TYPES = {"LtiResourceLinkRequest", "LtiDeepLinkingRequest"}


class LtiAdapter(LmsProvider):
    """config: issuer (платформа), client_id, deployment_ids[list], auth_login_url, jwks_url, launch_url (redirect_uri инструмента),
    kid (идентификатор ключа инструмента), audience?. secrets: private_key_pem (ключ инструмента; публичная часть — в jwks())."""

    provider = "moodle_lti"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None, *, jwk_client: Any = None) -> None:
        super().__init__(config, secrets)
        self.issuer = str(self.config.get("issuer") or "")
        self.client_id = str(self.config.get("client_id") or "")
        self.auth_login_url = str(self.config.get("auth_login_url") or "")
        self.jwks_url = str(self.config.get("jwks_url") or "")
        self.launch_url = str(self.config.get("launch_url") or "")
        self.deployment_ids = [str(d) for d in (self.config.get("deployment_ids") or ([] if not self.config.get("deployment_id") else [self.config["deployment_id"]]))]
        self.kid = str(self.config.get("kid") or "proctoring-lti-1")
        if not self.issuer or not self.client_id or not self.auth_login_url or not self.jwks_url:
            raise AdapterError("LTI: требуются issuer, client_id, auth_login_url, jwks_url")
        self._jwk_client = jwk_client

    def matches(self, iss: str | None, client_id: str | None = None) -> bool:
        return bool(iss) and iss == self.issuer and (not client_id or client_id == self.client_id)

    # ---------------------------------------------------------------- login init
    def login_init_url(self, params: dict[str, Any], *, state: str, nonce: str) -> str:
        if params.get("iss") and params["iss"] != self.issuer:
            raise AdapterError("LTI: неизвестная платформа (iss)")
        if not params.get("login_hint"):
            raise AdapterError("LTI: отсутствует login_hint")
        redirect_uri = params.get("target_link_uri") or self.launch_url
        if self.launch_url and redirect_uri != self.launch_url and not str(redirect_uri).startswith(self.launch_url):
            raise AdapterError("LTI: target_link_uri не соответствует инструменту")
        q = {
            "scope": "openid", "response_type": "id_token", "response_mode": "form_post", "prompt": "none",
            "client_id": params.get("client_id") or self.client_id, "redirect_uri": redirect_uri, "login_hint": params["login_hint"],
            "state": state, "nonce": nonce,
        }
        if params.get("lti_message_hint"):
            q["lti_message_hint"] = params["lti_message_hint"]
        sep = "&" if "?" in self.auth_login_url else "?"
        return f"{self.auth_login_url}{sep}{urlencode(q)}"

    # ---------------------------------------------------------------- launch
    def _platform_key(self, id_token: str) -> Any:
        if self._jwk_client is None:
            self._jwk_client = jwt.PyJWKClient(self.jwks_url, cache_keys=True, lifespan=3600)
        return self._jwk_client.get_signing_key_from_jwt(id_token).key

    def validate_launch(self, id_token: str, *, nonce: str) -> dict[str, Any]:
        try:
            key = self._platform_key(id_token)
            claims = jwt.decode(id_token, key, algorithms=["RS256"], audience=self.client_id, issuer=self.issuer, leeway=60)
        except jwt.PyJWTError as exc:
            raise AdapterError(f"LTI: id_token не прошёл проверку ({type(exc).__name__})") from exc
        if claims.get("nonce") != nonce:
            raise AdapterError("LTI: nonce не совпадает")
        dep = claims.get(CLAIM + "deployment_id")
        if self.deployment_ids and dep not in self.deployment_ids:
            raise AdapterError("LTI: неизвестный deployment_id")
        if claims.get(CLAIM + "message_type") not in MESSAGE_TYPES:
            raise AdapterError("LTI: неподдерживаемый message_type")
        if claims.get(CLAIM + "version") not in (None, "1.3.0"):
            raise AdapterError("LTI: неподдерживаемая версия")
        custom = claims.get(CLAIM + "custom") or {}
        roles = [str(r).rsplit("#", 1)[-1].lower() for r in claims.get(CLAIM + "roles") or []]
        role = "teacher" if any(r in {"instructor", "teacher", "administrator", "contentdeveloper"} for r in roles) else "student"
        name = claims.get("name") or " ".join(x for x in (claims.get("given_name"), claims.get("family_name")) if x) or claims.get("email") or claims["sub"]
        return {
            "sub": str(claims["sub"]), "email": (claims.get("email") or "").lower() or None, "name": str(name), "roles": roles, "role": role,
            "deployment_id": dep, "exam_id": custom.get("exam_id"), "custom": custom, "message_type": claims.get(CLAIM + "message_type"),
            "resource_link": claims.get(CLAIM + "resource_link") or {}, "context": claims.get(CLAIM + "context") or {},
            "return_url": (claims.get(CLAIM + "launch_presentation") or {}).get("return_url"), "iss": claims.get("iss"),
        }

    # ---------------------------------------------------------------- tool keys
    def jwks(self) -> dict[str, Any]:
        pem = self.secret("private_key_pem")
        if not pem:
            return {"keys": []}
        try:
            from cryptography.hazmat.primitives import serialization

            priv = serialization.load_pem_private_key(pem.encode() if isinstance(pem, str) else pem, password=None)
            import json

            jwk = json.loads(RSAAlgorithm.to_jwk(priv.public_key()))
        except Exception as exc:  # noqa: BLE001
            raise AdapterError(f"LTI: некорректный private_key_pem ({type(exc).__name__})") from exc
        jwk.update({"kid": self.kid, "alg": "RS256", "use": "sig"})
        return {"keys": [jwk]}

    def sign_client_assertion(self, token_url: str) -> str:
        """JWT для client_credentials (Assignment/Grade services) — подпись ключом инструмента."""
        pem = self.secret("private_key_pem")
        if not pem:
            raise AdapterError("LTI: не задан private_key_pem")
        now = int(time.time())
        return jwt.encode({"iss": self.client_id, "sub": self.client_id, "aud": token_url, "iat": now, "exp": now + 300, "jti": f"{now}-{self.kid}"}, pem, algorithm="RS256", headers={"kid": self.kid})

    async def test_connection(self) -> dict[str, Any]:
        import httpx

        try:
            async with httpx.AsyncClient(timeout=10) as c:
                res = await c.get(self.jwks_url)
                ok = res.status_code < 400 and "keys" in res.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise AdapterError(f"LTI: JWKS платформы недоступен ({type(exc).__name__})") from exc
        return {"ok": ok, "provider": self.provider}
