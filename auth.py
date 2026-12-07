"""
Dropzyy 1 - Authentication, Password Hashing & JWT Security Utilities
Uses industry-standard bcrypt for password hashing and PyJWT for bearer tokens.
Maintains backwards compatibility with legacy SHA-256 hashes.
"""
import os
import hmac
import secrets
import datetime
import hashlib
from typing import Optional, Dict, Any
import bcrypt
import jwt
from dotenv import load_dotenv

load_dotenv()

_env_secret = os.getenv("SECRET_KEY", "").strip()
_ephemeral_secret = secrets.token_urlsafe(48) if not _env_secret else ""
_persistent_mongo_secret: Optional[str] = None


def get_secret_key() -> str:
    """Return JWT signing key from SECRET_KEY env var, or persist one in MongoDB across restarts."""
    global _persistent_mongo_secret
    env_val = os.getenv("SECRET_KEY", "").strip() or _env_secret
    if env_val:
        return env_val
    if _persistent_mongo_secret:
        return _persistent_mongo_secret
    if os.getenv("MONGODB_URI", "").strip():
        try:
            import mongo_db
            if mongo_db.is_mongo_active():
                db_m = mongo_db.get_mongo_db()
                if db_m is not None:
                    coll = db_m["platform_settings"]
                    doc = coll.find_one({"_id": "jwt_signing_key"})
                    if doc and doc.get("value"):
                        _persistent_mongo_secret = str(doc["value"])
                        return _persistent_mongo_secret
                    candidate = secrets.token_urlsafe(48)
                    coll.update_one(
                        {"_id": "jwt_signing_key"},
                        {"$setOnInsert": {"value": candidate, "created_at": datetime.datetime.utcnow().isoformat()}},
                        upsert=True,
                    )
                    stored = coll.find_one({"_id": "jwt_signing_key"})
                    if stored and stored.get("value"):
                        _persistent_mongo_secret = str(stored["value"])
                        return _persistent_mongo_secret
        except Exception as err:
            print(f"[AUTH KEY STORE NOTICE] {err}")
    return _ephemeral_secret


SECRET_KEY = _env_secret or _ephemeral_secret
JWT_ALGORITHM = os.getenv("JWT_ALGORITHM", "HS256")
JWT_EXPIRE_HOURS = int(os.getenv("JWT_EXPIRE_HOURS", "720"))
LEGACY_SALTS = ["dropzyy_kirana_salt_2026", "freshkart_kirana_salt_2026"]

def hash_password(password: str) -> str:
    """
    Hash a password using bcrypt with random salt.
    Truncates to 72 bytes to adhere to bcrypt standard limits.
    """
    if not password:
        return ""
    pw_bytes = password.encode('utf-8')[:72]
    return bcrypt.hashpw(pw_bytes, bcrypt.gensalt()).decode('utf-8')

def verify_password(plain_password: str, hashed_password: str) -> bool:
    """
    Verify plain password against hashed password.
    Supports modern bcrypt ($2b$, $2a$, $2y$) and falls back to legacy SHA-256 with salt.
    """
    if not plain_password or not hashed_password:
        return False

    pw_bytes = plain_password.encode('utf-8')[:72]

    # 1. Bcrypt verification
    try:
        if hashed_password.startswith(('$2b$', '$2a$', '$2y$')):
            return bcrypt.checkpw(pw_bytes, hashed_password.encode('utf-8'))
    except Exception:
        pass

    # 2. Legacy SHA-256 verification (for backwards compatibility with existing records)
    for salt in LEGACY_SALTS:
        try:
            legacy_hash = hashlib.sha256((plain_password + salt).encode('utf-8')).hexdigest()
            if hmac.compare_digest(legacy_hash, str(hashed_password)):
                return True
        except Exception:
            pass

    return False

def create_access_token(user_id: Any, username: str, role: str, expires_hours: Optional[int] = None) -> str:
    """
    Create a signed JWT access token for authentication.
    """
    hours = expires_hours or JWT_EXPIRE_HOURS
    expire = datetime.datetime.utcnow() + datetime.timedelta(hours=hours)
    payload: Dict[str, Any] = {
        "sub": str(user_id),
        "username": username or "",
        "role": role or "customer",
        "exp": expire,
        "iat": datetime.datetime.utcnow()
    }
    return jwt.encode(payload, get_secret_key(), algorithm=JWT_ALGORITHM)

def decode_access_token(token: str) -> Optional[Dict[str, Any]]:
    """
    Decode and validate a JWT access token.
    Returns decoded payload dictionary or None if invalid/expired.
    """
    if not token:
        return None
    # Strip optional 'Bearer ' prefix if present
    clean_token = token.replace("Bearer ", "").replace("bearer ", "").strip()
    try:
        payload = jwt.decode(clean_token, get_secret_key(), algorithms=[JWT_ALGORITHM])
        return payload
    except Exception:
        return None
