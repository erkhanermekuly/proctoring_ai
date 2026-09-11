"""SAML2 SSO adapter (enterprise, ТЗ §19). Реализация — через optional python3-saml; без него — AdapterUnavailable."""

from __future__ import annotations

from typing import Any

from .base import AdapterError, AdapterUnavailable, ExternalUser, IdentityProvider

DEFAULT_ATTRS = {"email": "email", "full_name": "displayName", "external_id": "uid", "groups": "groups", "student_id": "studentId"}


class SamlAdapter(IdentityProvider):
    """config: sp{entity_id, acs_url, sls_url?}, idp{entity_id, sso_url, slo_url?}, attributes{...}, name_id_format?, strict(true).
    secrets: idp_x509cert, sp_x509cert?, sp_private_key?."""

    provider = "saml"

    def __init__(self, config: dict[str, Any] | None = None, secrets: dict[str, Any] | None = None) -> None:
        super().__init__(config, secrets)
        self.attrs = {**DEFAULT_ATTRS, **(self.config.get("attributes") or {})}

    def _settings(self) -> dict[str, Any]:
        sp = self.config.get("sp") or {}
        idp = self.config.get("idp") or {}
        if not sp.get("entity_id") or not sp.get("acs_url") or not idp.get("entity_id") or not idp.get("sso_url"):
            raise AdapterError("SAML: требуются sp.entity_id, sp.acs_url, idp.entity_id, idp.sso_url")
        return {
            "strict": bool(self.config.get("strict", True)),
            "debug": False,
            "sp": {"entityId": sp["entity_id"], "assertionConsumerService": {"url": sp["acs_url"], "binding": "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"}, "NameIDFormat": self.config.get("name_id_format", "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress"), "x509cert": self.secret("sp_x509cert", ""), "privateKey": self.secret("sp_private_key", "")},
            "idp": {"entityId": idp["entity_id"], "singleSignOnService": {"url": idp["sso_url"], "binding": "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"}, "x509cert": self.secret("idp_x509cert", "")},
            "security": {"wantAssertionsSigned": True, "wantNameId": True},
        }

    @staticmethod
    def _lib() -> Any:
        try:
            from onelogin.saml2.auth import OneLogin_Saml2_Auth  # type: ignore[import-not-found]
            from onelogin.saml2.settings import OneLogin_Saml2_Settings  # type: ignore[import-not-found]
        except ImportError as exc:
            raise AdapterUnavailable("SAML: не установлен пакет python3-saml (optional extra 'saml')") from exc
        return OneLogin_Saml2_Auth, OneLogin_Saml2_Settings

    @staticmethod
    def _request_data(url: str, post_data: dict[str, Any] | None = None, get_data: dict[str, Any] | None = None) -> dict[str, Any]:
        from urllib.parse import urlsplit

        u = urlsplit(url)
        return {"https": "on" if u.scheme == "https" else "off", "http_host": u.netloc, "script_name": u.path, "get_data": dict(get_data or {}), "post_data": dict(post_data or {})}

    def metadata(self) -> str:
        _, settings_cls = self._lib()
        s = settings_cls(settings=self._settings(), sp_validation_only=True)
        meta = s.get_sp_metadata()
        errors = s.validate_metadata(meta)
        if errors:
            raise AdapterError(f"SAML metadata невалидна: {', '.join(errors)}")
        return meta.decode() if isinstance(meta, bytes) else str(meta)

    def login_url(self, *, relay_state: str, acs_url: str | None = None) -> str:
        auth_cls, _ = self._lib()
        cfg = self._settings()
        auth = auth_cls(self._request_data(acs_url or cfg["sp"]["assertionConsumerService"]["url"]), cfg)
        return auth.login(return_to=relay_state)

    def process_response(self, *, saml_response: str, acs_url: str, relay_state: str | None = None) -> ExternalUser:
        auth_cls, _ = self._lib()
        auth = auth_cls(self._request_data(acs_url, {"SAMLResponse": saml_response, "RelayState": relay_state or ""}), self._settings())
        auth.process_response()
        if auth.get_errors() or not auth.is_authenticated():
            raise AdapterError("SAML: ответ IdP не прошёл проверку")
        attrs = {k: (v if isinstance(v, list) else [v]) for k, v in (auth.get_attributes() or {}).items()}
        return self.map_attributes(attrs, name_id=auth.get_nameid())

    def map_attributes(self, attrs: dict[str, list[Any]], *, name_id: str | None = None) -> ExternalUser:
        a = self.attrs

        def one(key: str) -> Any:
            v = attrs.get(a[key]) or []
            return v[0] if v else None

        email = one("email") or name_id
        ext = one("external_id") or name_id
        if not email or not ext:
            raise AdapterError("SAML: в утверждении нет email/идентификатора")
        return ExternalUser(external_id=str(ext), email=str(email).lower(), full_name=str(one("full_name") or email), student_id=(str(one("student_id")) if one("student_id") else None), group_codes=[str(g) for g in attrs.get(a["groups"]) or []])

    async def authorization_url(self, *, state: str, nonce: str, redirect_uri: str, code_verifier: str | None = None) -> str:  # noqa: ARG002
        return self.login_url(relay_state=state, acs_url=redirect_uri)
