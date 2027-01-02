"""Demo sign-in for local development while AWS Cognito is unavailable.

The Node auth server (backend/lib/demoAuth.js) issues HS256 tokens shaped like Cognito ID tokens for the
demo users in INFERXE_DEMO_USERS. Services accept them only when all of these hold:
  INFERXE_DEMO_AUTH=1, INFERXE_DEMO_AUTH_SECRET is at least 32 characters, and the environment
  (INFERXE_ENV / APP_ENV / ENVIRONMENT / NODE_ENV) is not production or staging.
Demo tokens carry kid "inferxe-demo", so they are never confused with Cognito (RS256) or admin session tokens.
"""
import os
from typing import Any, Dict, Optional

import jwt

DEMO_KID = "inferxe-demo"
_BLOCKED_ENVS = {"production", "prod", "staging"}


def _secret() -> str:
    return os.getenv("INFERXE_DEMO_AUTH_SECRET", "").strip()


def is_enabled() -> bool:
    if os.getenv("INFERXE_DEMO_AUTH", "").strip() != "1" or len(_secret()) < 32:
        return False
    envs = (os.getenv(name, "").strip().lower() for name in ("INFERXE_ENV", "APP_ENV", "ENVIRONMENT", "NODE_ENV"))
    return not any(env in _BLOCKED_ENVS for env in envs)


def verify(token: str) -> Optional[Dict[str, Any]]:
    """Claims of a valid demo token; None when demo mode is off or this is not a demo token.

    Raises jwt.PyJWTError for a demo token that is forged, expired or malformed.
    """
    if not is_enabled():
        return None
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError:
        return None
    if header.get("kid") != DEMO_KID:
        return None
    claims = jwt.decode(
        token,
        _secret(),
        algorithms=["HS256"],
        options={"verify_aud": False, "require": ["exp", "iat", "sub", "email", "token_use"]},
    )
    if claims.get("token_use") != "id":
        raise jwt.InvalidTokenError("Demo token must be an id token.")
    return claims
