"""Dev-only demo sign-in (backend/demo_auth.py): gating and acceptance by the three Python verifiers."""
import time

import jwt
import pytest
from fastapi import HTTPException

import demo_auth

SECRET = "s" * 40
SUB = "11111111-2222-3333-4444-555555555555"


def demo_token(secret=SECRET, **overrides):
    now = int(time.time())
    claims = {"sub": SUB, "email": "demo@example.com", "token_use": "id", "iat": now, "exp": now + 600, **overrides}
    return jwt.encode(claims, secret, algorithm="HS256", headers={"kid": demo_auth.DEMO_KID})


@pytest.fixture
def demo_on(monkeypatch):
    for name in ("INFERXE_ENV", "APP_ENV", "ENVIRONMENT", "NODE_ENV"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("INFERXE_DEMO_AUTH", "1")
    monkeypatch.setenv("INFERXE_DEMO_AUTH_SECRET", SECRET)


def test_off_by_default(monkeypatch):
    monkeypatch.delenv("INFERXE_DEMO_AUTH", raising=False)
    assert demo_auth.verify(demo_token()) is None


@pytest.mark.parametrize("name,value", [("INFERXE_ENV", "production"), ("NODE_ENV", "production"), ("APP_ENV", "staging")])
def test_refused_in_production(demo_on, monkeypatch, name, value):
    monkeypatch.setenv(name, value)
    assert demo_auth.verify(demo_token()) is None


def test_valid_forged_and_expired(demo_on):
    assert demo_auth.verify(demo_token())["sub"] == SUB
    with pytest.raises(jwt.PyJWTError):
        demo_auth.verify(demo_token(secret="w" * 40))
    with pytest.raises(jwt.PyJWTError):
        demo_auth.verify(demo_token(exp=int(time.time()) - 60))


def test_all_python_verifiers_accept_demo_and_reject_forged(demo_on):
    from inference.auth import verify_cognito_jwt
    from llm_portal.auth import verify_token
    from notifications.auth import verify_cognito_jwt as notifications_verify

    good, forged = demo_token(), demo_token(secret="w" * 40)
    assert verify_cognito_jwt(good)["sub"] == SUB
    assert verify_token(good)["sub"] == SUB
    assert notifications_verify(good).user_id == SUB
    for verify in (verify_cognito_jwt, verify_token, notifications_verify):
        with pytest.raises(HTTPException) as err:
            verify(forged)
        assert err.value.status_code == 401
