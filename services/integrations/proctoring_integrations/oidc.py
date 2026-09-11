"""OIDC SSO adapter (ТЗ §19, §22): discovery, authorization URL (state/nonce/PKCE), обмен кода, userinfo, маппинг claims."""

from __future__ import annotations

from typing import Any

import httpx
import jwt
from authlib.integrations.httpx_client import AsyncOAuth2Client

from .base import AdapterError, ExternalUser, IdentityProvider

DEFAULT_CLAIMS = {"external_id": "sub", "email": "email", "full_name": "name", "username": "preferred_username", "groups": "groups", "roles": "roles", "student_id": "student_id"}


class OidcAdapter(IdentityProvider):
    """config: issuer, client_id, scopes (list), claims{...}, discovery_url?, verify_id_token(true), role_map{claim_value: role}.
    secrets: client_secret."""

    provider = "oidc"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
        super().__init__(config, secrets)
        self.issuer = str(self.config.get("issuer") or "").rstrip("/")
        self.client_id = str(self.config.get("client_id") or "")
        if not self.issuer or not self.client_id:
            raise AdapterError("OIDC: требуются issuer и client_id")
        self.scopes = list(self.config.get("scopes") or ["openid", "email", "profile"])
        self.claims = {**DEFAULT_CLAIMS, **(self.config.get("claims") or {})}
        self._transport = transport
        self._discovery: dict[str, Any] | None = self.config.get("discovery") or None
        self._jwk_client: Any = None

    def _client(self, **kwargs: Any) -> AsyncOAuth2Client:
        return AsyncOAuth2Client(client_id=self.client_id, client_secret=self.secret("client_secret"), scope=" ".join(self.scopes), code_challenge_method="S256", transport=self._transport, timeout=15, **kwargs)

    async def discover(self) -> dict[str, Any]:
        if self._discovery:
            return self._discovery
        url = self.config.get("discovery_url") or f"{self.issuer}/.well-known/openid-configuration"
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=10) as c:
                res = await c.get(url)
                res.raise_for_status()
                self._discovery = res.json()
        except (httpx.HTTPError, ValueError) as exc:
            raise AdapterError(f"OIDC discovery недоступен: {type(exc).__name__}") from exc
        return self._discovery or {}

    async def test_connection(self) -> dict[str, Any]:
        d = await self.discover()
        return {"ok": bool(d.get("authorization_endpoint")), "provider": self.provider, "issuer": d.get("issuer")}

    async def authorization_url(self, *, state: str, nonce: str, redirect_uri: str, code_verifier: str | None = None) -> str:
        d = await self.discover()
        client = self._client(redirect_uri=redirect_uri)
        url, _ = client.create_authorization_url(d["authorization_endpoint"], state=state, nonce=nonce, code_verifier=code_verifier)
        await client.aclose()
        return url

    async def exchange_code(self, code: str, *, redirect_uri: str, code_verifier: str | None = None, nonce: str | None = None) -> dict[str, Any]:
        d = await self.discover()
        client = self._client(redirect_uri=redirect_uri)
        try:
            tokens = await client.fetch_token(d["token_endpoint"], code=code, code_verifier=code_verifier, grant_type="authorization_code")
        except Exception as exc:  # noqa: BLE001 — не раскрываем тело ответа IdP
            raise AdapterError(f"OIDC: обмен кода отклонён ({type(exc).__name__})") from exc
        finally:
            await client.aclose()
        tokens = dict(tokens)
        if tokens.get("id_token"):
            tokens["id_claims"] = self._verify_id_token(tokens["id_token"], d, nonce)
        return tokens

    def _verify_id_token(self, id_token: str, discovery: dict[str, Any], nonce: str | None) -> dict[str, Any]:
        if not self.config.get("verify_id_token", True):
            claims = jwt.decode(id_token, options={"verify_signature": False, "verify_aud": False, "verify_exp": False})
        else:
            try:
                if self._jwk_client is None:
                    self._jwk_client = jwt.PyJWKClient(discovery["jwks_uri"], cache_keys=True, lifespan=3600)
                key = self._jwk_client.get_signing_key_from_jwt(id_token).key
                claims = jwt.decode(id_token, key, algorithms=["RS256", "ES256", "PS256"], audience=self.client_id, issuer=discovery.get("issuer") or self.issuer)
            except jwt.PyJWTError as exc:
                raise AdapterError(f"OIDC: id_token не прошёл проверку ({type(exc).__name__})") from exc
        if nonce and claims.get("nonce") != nonce:
            raise AdapterError("OIDC: nonce не совпадает")
        return claims

    async def userinfo(self, tokens: dict[str, Any]) -> ExternalUser:
        d = await self.discover()
        claims: dict[str, Any] = dict(tokens.get("id_claims") or {})
        if d.get("userinfo_endpoint") and tokens.get("access_token"):
            try:
                async with httpx.AsyncClient(transport=self._transport, timeout=10) as c:
                    res = await c.get(d["userinfo_endpoint"], headers={"Authorization": f"Bearer {tokens['access_token']}"})
                    if res.status_code < 400:
                        claims = {**claims, **res.json()}
            except (httpx.HTTPError, ValueError):
                pass
        return self.map_claims(claims)

    def map_claims(self, claims: dict[str, Any]) -> ExternalUser:
        c = self.claims
        sub = claims.get(c["external_id"])
        email = claims.get(c["email"])
        if not sub or not email:
            raise AdapterError("OIDC: в claims нет sub/email")
        groups = claims.get(c["groups"]) or []
        roles_claim = claims.get(c["roles"]) or []
        role_map: dict[str, str] = self.config.get("role_map") or {}
        roles = [role_map[r] for r in (roles_claim if isinstance(roles_claim, list) else [roles_claim]) if r in role_map]
        name = claims.get(c["full_name"]) or " ".join(x for x in (claims.get("given_name"), claims.get("family_name")) if x) or str(email)
        return ExternalUser(external_id=str(sub), email=str(email).lower(), full_name=str(name), username=claims.get(c["username"]), student_id=(str(claims.get(c["student_id"])) if claims.get(c["student_id"]) else None), group_codes=[str(g) for g in (groups if isinstance(groups, list) else [groups])], roles=roles, locale=claims.get("locale"))
