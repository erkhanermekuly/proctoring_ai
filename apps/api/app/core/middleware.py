"""Correlation ID, security headers (CSP/HSTS/frame-ancestors/nosniff), метрики запросов (ТЗ §22, §25)."""

from __future__ import annotations

import time
import uuid

from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response

from . import metrics
from .config import settings
from .logging import correlation_id_var, get_logger

log = get_logger("http")

CSP = (
    "default-src 'self'; "
    "script-src 'self' 'wasm-unsafe-eval'; "
    "worker-src 'self' blob:; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob: mediastream:; "
    "connect-src 'self' ws: wss: {minio}; "
    "font-src 'self' data:; "
    "frame-ancestors 'none'; "
    "base-uri 'self'; form-action 'self'; object-src 'none'"
)


def client_ip(request: Request) -> str:
    client = request.client.host if request.client else "unknown"
    if client in settings.trusted_proxies:
        xff = request.headers.get("x-forwarded-for")
        if xff:
            return xff.split(",")[0].strip()
    return client


class CorrelationIdMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        cid = request.headers.get("x-correlation-id") or request.headers.get("x-request-id") or uuid.uuid4().hex
        request.state.correlation_id = cid
        token = correlation_id_var.set(cid)
        started = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:
            metrics.http_5xx_total.inc()
            raise
        finally:
            correlation_id_var.reset(token)
        elapsed = time.perf_counter() - started
        route = getattr(request.scope.get("route"), "path", request.url.path)
        if settings.metrics_enabled and not route.endswith("/metrics"):
            metrics.api_latency.labels(request.method, route).observe(elapsed)
            metrics.http_requests_total.labels(request.method, route, str(response.status_code)).inc()
            if response.status_code >= 500:
                metrics.http_5xx_total.inc()
        response.headers["X-Correlation-Id"] = cid
        if elapsed > 1.0 or response.status_code >= 500:
            log.warning("slow_or_failed_request", method=request.method, route=route, status=response.status_code, ms=int(elapsed * 1000))
        return response


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next: RequestResponseEndpoint) -> Response:
        response = await call_next(request)
        minio = settings.minio_public_endpoint or ""
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("X-Frame-Options", "DENY")
        response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
        response.headers.setdefault("Permissions-Policy", "camera=(self), microphone=(self), display-capture=(self), geolocation=()")
        response.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
        if not request.url.path.startswith("/docs") and not request.url.path.startswith("/redoc"):
            response.headers.setdefault("Content-Security-Policy", CSP.format(minio=minio))
        if settings.is_production or settings.cookie_secure:
            response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
        response.headers.setdefault("Cache-Control", "no-store")
        return response
