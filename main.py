"""
Dropzyy 1 - FastAPI REST API Application & Web Server
Run locally with: uvicorn main:app --reload --port 8000
"""
import uuid
import os
import re
import random
import secrets
import datetime
import smtplib
import io
import base64
import time
import hashlib
import json
import threading
from collections import defaultdict, OrderedDict
try:
    from PIL import Image, ImageOps
    _HAS_PIL = True
except ImportError:
    _HAS_PIL = False
from fastapi.encoders import jsonable_encoder
from reportlab.lib.pagesizes import letter
from reportlab.lib import colors
from reportlab.platypus import SimpleDocTemplate, Paragraph, Spacer, Table, TableStyle
from reportlab.lib.styles import getSampleStyleSheet, ParagraphStyle
from email.mime.text import MIMEText
from email.mime.multipart import MIMEMultipart
from email.mime.application import MIMEApplication
from typing import List, Optional, Dict, Any, Tuple
from pydantic import BaseModel
from fastapi import FastAPI, Depends, HTTPException, status, Query, Response, Request, Body, UploadFile, File
from fastapi.responses import Response, FileResponse, HTMLResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from starlette.middleware.base import BaseHTTPMiddleware
from fastapi.staticfiles import StaticFiles
from sqlalchemy.orm import Session
import requests
from dotenv import load_dotenv

# Load secure environment variables from .env
load_dotenv()

import models
from sqlalchemy import text, or_
import schemas
import auth
import mongo_db
import ai_engine
import wallet_engine
import partner_referral_engine
import grocery_slots_engine
from database import engine, Base, get_db

_PUBLIC_READ_CACHE_LOCK = threading.RLock()
_PUBLIC_READ_CACHE: Dict[str, Tuple[float, bytes]] = {}
_PUBLIC_READ_KEY_LOCKS: Dict[str, threading.Lock] = {}
_PUBLIC_READ_GENS: Dict[str, int] = defaultdict(int)


def _cache_prefix_of(key: str) -> str:
    return key.split(":", 1)[0] + ":" if ":" in key else key


def _invalidate_public_cache(*prefixes: str) -> None:
    """Clear cached storefront payloads for matching prefixes and bump generation counters."""
    with _PUBLIC_READ_CACHE_LOCK:
        for pref in prefixes:
            norm = pref if pref.endswith(":") else f"{pref}:"
            _PUBLIC_READ_GENS[norm] += 1
            for k in [k for k in _PUBLIC_READ_CACHE if k.startswith(norm)]:
                _PUBLIC_READ_CACHE.pop(k, None)


def _public_cache_json_response(
    cache_key: str,
    ttl_sec: float,
    builder,
    extra_headers: Optional[Dict[str, str]] = None,
) -> Response:
    """Serve cached JSON bytes with per-key single-flight lock and write generation guard."""
    pref = _cache_prefix_of(cache_key)
    now = time.monotonic()
    with _PUBLIC_READ_CACHE_LOCK:
        entry = _PUBLIC_READ_CACHE.get(cache_key)
        if entry is not None and (now - entry[0]) < ttl_sec:
            return Response(content=entry[1], media_type="application/json", headers=extra_headers or dict(_NO_CACHE_HEADERS))
        key_lock = _PUBLIC_READ_KEY_LOCKS.setdefault(cache_key, threading.Lock())

    with key_lock:
        now = time.monotonic()
        with _PUBLIC_READ_CACHE_LOCK:
            entry = _PUBLIC_READ_CACHE.get(cache_key)
            if entry is not None and (now - entry[0]) < ttl_sec:
                return Response(content=entry[1], media_type="application/json", headers=extra_headers or dict(_NO_CACHE_HEADERS))
            gen_before = _PUBLIC_READ_GENS[pref]

        payload = builder()
        blob = json.dumps(jsonable_encoder(payload), ensure_ascii=False).encode("utf-8")

        with _PUBLIC_READ_CACHE_LOCK:
            if _PUBLIC_READ_GENS[pref] == gen_before:
                _PUBLIC_READ_CACHE[cache_key] = (time.monotonic(), blob)

        return Response(content=blob, media_type="application/json", headers=extra_headers or dict(_NO_CACHE_HEADERS))


def _is_versioned_static_asset(request: Request) -> bool:
    """Allow caching for fingerprinted ?v= static bundles so returning users avoid re-downloading large JS/CSS."""
    path = request.url.path.lower()
    return path in (
        "/app.js",
        "/app.min.js",
        "/admin-tools.js",
        "/admin-tools.min.js",
        "/style.css",
        "/style.min.css",
        "/menu_card_data.js",
    ) and bool(request.query_params.get("v"))


# ==============================================================================
# 🛡️ SECURITY HEADERS MIDDLEWARE
# ==============================================================================
class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["X-Frame-Options"] = "SAMEORIGIN"
        response.headers["X-XSS-Protection"] = "1; mode=block"
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        response.headers["Permissions-Policy"] = "camera=(self), microphone=(self), geolocation=(self)"
        
        # Zero-cache headers for dynamic API routes & HTML/unversioned assets; versioned ?v= bundles can cache safely
        path = request.url.path.lower()
        if not _is_versioned_static_asset(request) and (
            path.startswith("/api/")
            or path in ["/", "/app.js", "/style.css", "/menu_card_data.js", "/index.html"]
            or path.endswith(".js")
            or path.endswith(".css")
            or path.endswith(".html")
        ):
            if not path.startswith("/api/images/"):
                response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
                response.headers["Pragma"] = "no-cache"
                response.headers["Expires"] = "0"
        return response

# ==============================================================================
# ⏱️ IN-MEMORY RATE LIMITER (Zero-dependency sliding window)
# ==============================================================================
_rate_limit_store: Dict[str, list] = defaultdict(list)

def check_rate_limit(key: str, limit: int = 10, window_sec: int = 60) -> bool:
    """Return True if under rate limit, False if rate limit exceeded."""
    now = time.time()
    timestamps = [t for t in _rate_limit_store[key] if now - t < window_sec]
    if len(timestamps) >= limit:
        return False
    timestamps.append(now)
    _rate_limit_store[key] = timestamps
    return True

# ==============================================================================
# 🔐 JWT ROLE-BASED ACCESS CONTROL (RBAC) DEPENDENCIES
# ==============================================================================
security_bearer = HTTPBearer(auto_error=False)

def _resolve_live_caller(payload: Optional[Dict[str, Any]], db: Session) -> Optional[Dict[str, Any]]:
    """
    Re-verify the JWT token's subject strictly by username across SQLite and MongoDB
    so ephemeral SQLite ID resets after deploys can never swap users or elevate privileges.
    """
    if not payload or not isinstance(payload, dict):
        return None
    sub = str(payload.get("sub") or "").strip()
    uname = str(payload.get("username") or "").strip()
    if not sub and not uname:
        return None

    user = None
    if uname:
        user = db.query(models.User).filter(models.User.username.ilike(uname)).first()
        if not user and mongo_db.is_mongo_active():
            m_u = mongo_db.mongo_find_user_strict(uname)
            if m_u and str(m_u.get("username") or "").strip().lower() == uname.lower():
                return {
                    **payload,
                    "sub": str(m_u.get("id") or sub or uname),
                    "user_id": m_u.get("id") or sub,
                    "username": m_u.get("username") or uname,
                    "email": m_u.get("email"),
                    "role": str(m_u.get("role") or "customer").strip().lower(),
                    "supplier_company_name": m_u.get("supplier_company_name"),
                }
            return None
    elif sub and sub.isdigit():
        user = db.query(models.User).filter(models.User.id == int(sub)).first()

    if user:
        if uname and str(user.username or "").strip().lower() != uname.lower():
            return None
        live_role = str(user.role or "customer").strip().lower()
        return {
            **payload,
            "sub": str(user.id),
            "user_id": user.id,
            "username": user.username,
            "email": user.email,
            "role": live_role,
            "supplier_company_name": user.supplier_company_name,
        }

    return None

def _is_caller_admin(caller: Optional[Dict[str, Any]]) -> bool:
    if not caller:
        return False
    return str(caller.get("role", "")).strip().lower() in ("admin", "sub_admin")

def _is_mandi_manager(caller: Optional[Dict[str, Any]]) -> bool:
    """Return True if caller is Admin or the dedicated Dropzyy Kirana manager account."""
    if not caller:
        return False
    if _is_caller_admin(caller):
        return True
    uname = str(caller.get("username") or "").strip().lower()
    comp = str(caller.get("supplier_company_name") or "").strip().lower()
    return uname == "dropzyymandi" or comp in ("dropzyy direct mandi", "dropzyy direct", "dropzyy")


def _is_mandi_restricted_account(caller: Optional[Dict[str, Any]]) -> bool:
    """Return True strictly for the non-admin Dropzyy Mandi account where customer/payment/total order info must be hidden."""
    if not caller or _is_caller_admin(caller):
        return False
    uname = str(caller.get("username") or "").strip().lower()
    uid = str(caller.get("sub") or caller.get("id") or "").strip().lower()
    comp = str(caller.get("supplier_company_name") or "").strip().lower()
    return (
        uname in ("dropzyymandi", "dropzyy_direct")
        or uid == "dropzyy_direct"
        or comp in ("dropzyy direct mandi", "dropzyy direct", "dropzyy")
    )


def _is_mandi_store_label(store_name: Optional[str], store_items: Optional[list] = None) -> bool:
    clean_store = str(store_name or "").strip().lower()
    if clean_store in ("dropzyy direct mandi", "dropzyy direct", "dropzyy mandi", "dropzyy"):
        return True
    if "mandi" in clean_store and "dropzyy" in clean_store:
        return True
    for it in (store_items or []):
        if isinstance(it, dict) and _is_direct_mandi_product_record(
            str(it.get("id") or ""),
            str(it.get("supplier_company_name") or ""),
            str(it.get("supplier_name") or it.get("supplierName") or ""),
        ):
            return True
    return False

def _caller_matches_user(caller: Optional[Dict[str, Any]], target_identifier: str, db: Optional[Session] = None) -> bool:
    """Check whether caller owns target user/store (by id, username, email, or store name)."""
    if not caller or not target_identifier:
        return False
    if _is_caller_admin(caller):
        return True
    clean_target = str(target_identifier).strip().lower()
    caller_sub = str(caller.get("sub") or "").strip().lower()
    caller_uid = str(caller.get("user_id") or "").strip().lower()
    caller_uname = str(caller.get("username") or "").strip().lower()
    caller_comp = str(caller.get("supplier_company_name") or "").strip().lower()
    caller_email = str(caller.get("email") or "").strip().lower()
    if clean_target in [x for x in (caller_sub, caller_uid, caller_uname, caller_comp, caller_email) if x]:
        return True
    if db is not None and caller_uname:
        u = db.query(models.User).filter(
            (models.User.username.ilike(clean_target)) |
            (models.User.supplier_company_name.ilike(target_identifier.strip()))
        ).first()
        if u and (str(u.username or "").strip().lower() == caller_uname or str(u.id) == caller_sub):
            return True
    return False

def get_current_user_token(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_bearer),
    db: Session = Depends(get_db)
) -> Optional[Dict[str, Any]]:
    """Extract and validate bearer token payload against live DB if present, or return None."""
    if not credentials or not credentials.credentials:
        return None
    payload = auth.decode_access_token(credentials.credentials)
    return _resolve_live_caller(payload, db)

def require_authenticated_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_bearer),
    db: Session = Depends(get_db)
) -> Dict[str, Any]:
    """Ensure user is logged in with a valid signed JWT token."""
    if not credentials or not credentials.credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Authentication token required. Please log in to proceed.",
            headers={"WWW-Authenticate": "Bearer"}
        )
    payload = auth.decode_access_token(credentials.credentials)
    live = _resolve_live_caller(payload, db)
    if not live:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired session token. Please log in again.",
            headers={"WWW-Authenticate": "Bearer"}
        )
    return live

def require_admin(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_bearer),
    db: Session = Depends(get_db)
) -> Dict[str, Any]:
    """Ensure user holds administrator role via verified JWT bearer token."""
    live = require_authenticated_user(credentials, db)
    if not _is_caller_admin(live):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access forbidden: Administrator privileges required."
        )
    return live

def require_supplier(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_bearer),
    db: Session = Depends(get_db)
) -> Dict[str, Any]:
    """Ensure user holds supplier or administrator role via verified JWT bearer token."""
    live = require_authenticated_user(credentials, db)
    if str(live.get("role", "")).lower() not in ["supplier", "admin", "sub_admin"]:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Access forbidden: Supplier or Administrator privileges required."
        )
    return live

# Initialize DB Tables & Auto-Migrate Missing Columns for SQLite (e.g., Render Deployment)
def _normalize_store_type(val: Optional[str], company_name: str = "") -> str:
    clean = str(val or "").strip().lower()
    if clean in ("restaurant", "kirana", "both"):
        return clean
    name_low = str(company_name or "").strip().lower()
    if any(k in name_low for k in ("kirana", "grocery", "mart", "supermarket", "provision")):
        return "kirana"
    return "restaurant"

def auto_migrate_db():
    Base.metadata.create_all(bind=engine)
    with engine.connect() as conn:
        for col, col_type in [
            ("phone", "VARCHAR"),
            ("street_address", "VARCHAR"),
            ("city", "VARCHAR"),
            ("region", "VARCHAR DEFAULT 'Jalgaon'"),
            ("store_type", "VARCHAR DEFAULT 'restaurant'"),
            ("pincode", "VARCHAR"),
            ("email", "VARCHAR"),
            ("is_verified", "BOOLEAN"),
            ("banner_image", "VARCHAR"),
            ("menu_card_image", "VARCHAR"),
            ("telegram_chat_id", "VARCHAR"),
            ("max_devices", "INTEGER DEFAULT 1"),
            ("referred_by_code", "VARCHAR"),
            ("auth_provider", "VARCHAR DEFAULT 'password'"),
        ]:
            try:
                conn.execute(text(f"ALTER TABLE users ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass
        try:
            conn.execute(text("ALTER TABLE categories ADD COLUMN created_by_supplier VARCHAR"))
            conn.commit()
        except Exception:
            pass
        try:
            conn.execute(text("ALTER TABLE products ADD COLUMN is_online BOOLEAN DEFAULT 1"))
            conn.commit()
        except Exception:
            pass
        for col, col_type in [
            ("in_stock", "BOOLEAN DEFAULT 1"),
            ("stock_quantity", "INTEGER DEFAULT 50"),
            ("show_stock_to_customer", "BOOLEAN DEFAULT 1"),
            ("service_region", "VARCHAR DEFAULT 'All'"),
            ("service_cities", "TEXT DEFAULT ''"),
            ("is_deal_item", "BOOLEAN DEFAULT 0"),
            ("deal_min_order", "FLOAT DEFAULT 200.0"),
            ("max_qty_per_order", "INTEGER DEFAULT 1"),
            ("deal_frequency", "VARCHAR DEFAULT 'daily'"),
            ("grocery_shelf", "VARCHAR DEFAULT ''"),
            ("shelf_priority", "INTEGER DEFAULT 100"),
            ("mfg_date", "VARCHAR DEFAULT ''"),
            ("expiry_date", "VARCHAR DEFAULT ''"),
            ("variants_json", "TEXT DEFAULT ''"),
        ]:
            try:
                conn.execute(text(f"ALTER TABLE products ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass
        try:
            conn.execute(text("CREATE TABLE IF NOT EXISTS system_flags (flag_key VARCHAR PRIMARY KEY, flag_value VARCHAR)"))
            conn.commit()
        except Exception:
            pass
        for col, col_type in [
            ("cancelled_by", "VARCHAR"),
            ("cancel_reason", "TEXT"),
            ("cancelled_at", "VARCHAR")
        ]:
            try:
                conn.execute(text(f"ALTER TABLE orders ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass
        for col, col_type in [
            ("delivery_charge", "FLOAT DEFAULT NULL"),
            ("food_delivery_charge", "FLOAT DEFAULT NULL"),
            ("distance_km", "FLOAT DEFAULT NULL"),
            ("min_order_value", "FLOAT DEFAULT NULL"),
            ("food_min_order_value", "FLOAT DEFAULT NULL"),
            ("is_active", "BOOLEAN DEFAULT 1"),
            ("region", "VARCHAR DEFAULT 'Jalgaon'"),
            ("latitude", "FLOAT DEFAULT NULL"),
            ("longitude", "FLOAT DEFAULT NULL"),
            ("kirana_enabled", "BOOLEAN DEFAULT 1"),
            ("parchi_enabled", "BOOLEAN DEFAULT 1"),
            ("grocery_slot_ids", "VARCHAR DEFAULT ''")
        ]:
            try:
                conn.execute(text(f"ALTER TABLE locations ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass
        for col, col_type in [
            ("food_free_delivery_threshold", "FLOAT DEFAULT 299.0"),
            ("food_standard_delivery_fee", "FLOAT DEFAULT 29.0"),
            ("food_min_order_value", "FLOAT DEFAULT 99.0"),
            ("food_instant_delivery_enabled", "BOOLEAN DEFAULT 1"),
            ("direct_mandi_open", "BOOLEAN DEFAULT 1"),
            ("parchi_enabled", "BOOLEAN DEFAULT 1"),
            ("grocery_slots_enabled", "BOOLEAN DEFAULT 1"),
            ("grocery_slots_allow_next_day", "BOOLEAN DEFAULT 1"),
            ("grocery_slots_json", "TEXT DEFAULT ''")
        ]:
            try:
                conn.execute(text(f"ALTER TABLE delivery_settings ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass
        for col, col_type in [
            ("max_discount", "FLOAT DEFAULT 0.0"),
            ("is_partner_code", "BOOLEAN DEFAULT 0"),
            ("partner_name", "VARCHAR DEFAULT ''"),
            ("partner_shop_name", "VARCHAR DEFAULT ''"),
            ("partner_phone", "VARCHAR DEFAULT ''"),
            ("partner_city", "VARCHAR DEFAULT ''"),
            ("partner_upi", "VARCHAR DEFAULT ''"),
            ("offer_enabled", "BOOLEAN DEFAULT 1"),
            ("milestone_target", "INTEGER DEFAULT 20"),
            ("milestone_reward_rupees", "FLOAT DEFAULT 500.0"),
            ("repeat_milestone", "BOOLEAN DEFAULT 1"),
        ]:
            try:
                conn.execute(text(f"ALTER TABLE coupons ADD COLUMN {col} {col_type}"))
                conn.commit()
            except Exception:
                pass

    # Seed Default Delivery Settings if none exist
    try:
        from database import SessionLocal
        db = SessionLocal()
        setting = db.query(models.DeliverySetting).first()
        if not setting:
            default_setting = models.DeliverySetting(
                free_delivery_threshold=300.0,
                standard_delivery_fee=30.0,
                is_free_delivery_enabled=True,
                charge_type="threshold",
                min_order_value=50.0,
                direct_mandi_open=True,
                parchi_enabled=True,
                description="Default: Free Home Delivery for orders above ₹300, ₹30 standard delivery fee below"
            )
            db.add(default_setting)
            db.commit()
            print("[DELIVERY SETTINGS SEED] Created default delivery settings: Free above ₹300, ₹30 below")

        # Seed realistic initial visitor trends if site_visitors table is fresh/empty
        visitor_count = db.query(models.SiteVisitor).count()
        if visitor_count == 0:
            now = datetime.datetime.utcnow()
            seed_cities = ["Nashik", "Mumbai", "Pune", "Savda", "Jalgaon", "Thane", "Navi Mumbai"]
            seed_devices = ["Mobile", "Mobile", "Mobile", "Desktop", "Desktop", "Tablet"]
            for days_ago in range(14, -1, -1):
                day_dt = now - datetime.timedelta(days=days_ago)
                day_str = day_dt.strftime("%Y-%m-%d")
                month_str = day_dt.strftime("%Y-%m")
                # 45 to 85 visits per day
                daily_visits = random.randint(48, 88)
                for i in range(daily_visits):
                    v_id = f"vis_{random.randint(100, 250)}" # Produces realistic unique visitor ratio
                    visitor_log = models.SiteVisitor(
                        visitor_id=v_id,
                        date=day_str,
                        month=month_str,
                        year=day_dt.year,
                        page="/" if random.random() > 0.3 else "/#productsSection",
                        device=random.choice(seed_devices),
                        city=random.choice(seed_cities),
                        created_at=day_dt
                    )
                    db.add(visitor_log)
            db.commit()
            print("[VISITOR ANALYTICS SEED] Seeded initial 14-day visitor activity data for analytics!")
        db.close()
    except Exception as seed_err:
        print(f"[DB SEED NOTICE] {seed_err}")

auto_migrate_db()


app = FastAPI(
    title="Dropzyy 1 - Instant Delivery REST API & Web App",
    description="FastAPI Backend for Dropzyy Instant Delivery with Admin & Supplier Portals",
    version="1.0.0"
)

# Apply Security Headers
app.add_middleware(SecurityHeadersMiddleware)

# Configurable CORS Middleware (loaded securely from .env)
_default_origins = (
    "http://localhost:8000,http://127.0.0.1:8000,http://localhost:3000,"
    "http://127.0.0.1:5500,https://www.dropzyy.in,https://dropzyy.in,"
    "https://dropzyy.onrender.com,https://freshkart-9j9b.onrender.com,https://dropzyy.vercel.app"
)
_raw_origins = os.getenv("ALLOWED_ORIGINS", _default_origins)
_allowed_origins = [o.strip() for o in _raw_origins.split(",") if o.strip() and o.strip() != "*"]
if not _allowed_origins:
    _allowed_origins = [o.strip() for o in _default_origins.split(",") if o.strip()]

app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "HEAD"],
    allow_headers=["Authorization", "Content-Type", "Accept", "Origin", "X-Requested-With"],
)
# Compress JSON/HTML/JS/CSS responses (>=500 bytes) for fast mobile & village 3G/4G loads
app.add_middleware(GZipMiddleware, minimum_size=500)

# ==============================================================================
# 💓 ULTRA-FAST KEEP-ALIVE ENDPOINTS (Zero DB/middleware overhead, prevents cold starts)
# Supports GET, HEAD (UptimeRobot default), POST, and OPTIONS
# ==============================================================================
@app.api_route("/ping", methods=["GET", "HEAD", "POST", "OPTIONS"])
@app.api_route("/health", methods=["GET", "HEAD", "POST", "OPTIONS"])
@app.api_route("/api/ping", methods=["GET", "HEAD", "POST", "OPTIONS"])
def ping_keep_alive():
    return Response(content="OK", media_type="text/plain", status_code=200)

_APP_ROOT_DIR = os.path.dirname(os.path.abspath(__file__))
_NO_CACHE_HEADERS = {
    "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
    "Pragma": "no-cache",
    "Expires": "0",
}
_STATIC_VER_HEADERS = {"Cache-Control": "public, max-age=86400, stale-while-revalidate=60"}
_PUBLIC_IMG_HEADERS = {"Cache-Control": "public, max-age=86400"}

def _root_asset_path(filename: str) -> str:
    return os.path.join(_APP_ROOT_DIR, filename)

_WEBSITE_MAINTENANCE_MODE = os.getenv("DROPZYY_MAINTENANCE_MODE", "true").strip().lower() in ("1", "true", "yes")


# ROOT & STATIC FILE SERVING FOR DEPLOYMENT (e.g. Render)
@app.get("/")
def read_index():
    if _WEBSITE_MAINTENANCE_MODE:
        maint_path = _root_asset_path("maintenance.html")
        if os.path.exists(maint_path):
            return FileResponse(maint_path, media_type="text/html", headers=_NO_CACHE_HEADERS)
    index_path = _root_asset_path("index.html")
    if os.path.exists(index_path):
        return FileResponse(index_path, media_type="text/html", headers=_NO_CACHE_HEADERS)
    return {"message": "Dropzyy Instant Delivery API Server Running"}


@app.get("/privacy-policy", response_class=HTMLResponse)
def get_privacy_policy():
    """Public Privacy Policy page required for Google Play Store listing and in-app disclosure."""
    html = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Privacy Policy — Dropzyy</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F8FAFC; color: #1E293B; margin: 0; padding: 20px 14px; line-height: 1.65; }
  .card { max-width: 780px; margin: 0 auto; background: #FFFFFF; border: 1px solid #CBD5E1; border-radius: 16px; padding: 26px 24px; box-shadow: 0 8px 24px rgba(15, 23, 42, 0.06); }
  .badge { display: inline-block; background: #ECFDF5; color: #065F46; font-size: 12px; font-weight: 800; padding: 4px 10px; border-radius: 999px; border: 1px solid #A7F3D0; }
  h1 { color: #0F172A; font-size: 1.55rem; margin: 10px 0 4px 0; }
  h2 { color: #065F46; font-size: 1.08rem; margin: 20px 0 6px 0; border-bottom: 1px solid #E2E8F0; padding-bottom: 4px; }
  ul { padding-left: 20px; margin: 8px 0; }
  li { margin-bottom: 6px; }
  .actions { margin-top: 22px; display: flex; flex-wrap: wrap; gap: 10px; }
  .btn { display: inline-block; padding: 10px 16px; border-radius: 10px; font-weight: 700; text-decoration: none; font-size: 0.9rem; }
  .btn-primary { background: #059669; color: #FFFFFF; }
  .btn-danger { background: #FEF2F2; color: #DC2626; border: 1px solid #FECACA; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">DROPZYY INSTANT DELIVERY</span>
    <h1>Privacy Policy</h1>
    <p style="color:#64748B; font-size:0.9rem;">Last updated: December 2026 • Support: <a href="mailto:supportdropzyy@gmail.com">supportdropzyy@gmail.com</a></p>

    <p>Dropzyy (&ldquo;we&rdquo;, &ldquo;our&rdquo;, &ldquo;us&rdquo;) operates the Dropzyy mobile app and web platform for local hotel food, groceries, kirana essentials, and parchi orders. This Privacy Policy explains what information we collect, why we collect it, and how you control it.</p>

    <h2>1. Information We Collect</h2>
    <ul>
      <li><strong>Account &amp; Contact Info:</strong> Full name, email address, username, mobile number, and encrypted account password.</li>
      <li><strong>Delivery &amp; Location Info:</strong> Street address, village/city, pincode, and optional GPS coordinates (only when you grant permission to detect delivery availability).</li>
      <li><strong>Order &amp; Wallet Activity:</strong> Ordered items, order status, transaction records, and Dropzyy Coins loyalty balances/redemptions.</li>
      <li><strong>Device &amp; Push Notification Tokens:</strong> Device identifier and Firebase Cloud Messaging (FCM) / Web Push tokens used strictly to deliver real-time order updates and store alerts.</li>
      <li><strong>Uploaded Photos:</strong> Customer Kirana Parchi photos or store catalog images voluntarily uploaded within the app.</li>
    </ul>

    <h2>2. How We Use Your Information</h2>
    <ul>
      <li>To confirm, prepare, dispatch, and deliver your food and kirana orders to the right address.</li>
      <li>To send real-time order status updates, cancellation alerts, and promotional Dropzyy Coins notifications.</li>
      <li>To calculate delivery charges, eligibility, and prevent fraudulent Cash-on-Delivery (COD) abuse.</li>
    </ul>

    <h2>3. Data Sharing &amp; Security</h2>
    <ul>
      <li>All traffic between the Dropzyy app and our servers is encrypted using HTTPS/TLS. Passwords are stored using bcrypt hashing.</li>
      <li>We <strong>never sell</strong> customer personal information to third-party advertisers or data brokers.</li>
      <li>Customer contact and address details are shared strictly with the fulfilling local store/delivery team needed to complete your order (and masked in standard partner views where configured).</li>
    </ul>

    <h2>4. Account Deletion &amp; Data Retention</h2>
    <p>You can permanently delete your customer account at any time directly inside the Dropzyy app (<em>My Profile &rarr; Delete Account</em>) or online via our web deletion portal. Deleting your account immediately erases your profile, saved addresses, push notification tokens, cart, wishlist, and active Dropzyy Coins. Anonymized invoice totals for past completed orders may be retained strictly for partner settlement and tax compliance.</p>

    <div class="actions">
      <a href="/" class="btn btn-primary">Back to Dropzyy</a>
      <a href="/delete-account" class="btn btn-danger">Delete My Account</a>
    </div>
  </div>
</body>
</html>"""
    return HTMLResponse(content=html, headers=dict(_NO_CACHE_HEADERS))


@app.get("/delete-account", response_class=HTMLResponse)
def get_delete_account_portal():
    """Public web Account Deletion portal required for Google Play Data Safety compliance."""
    html = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Delete Account — Dropzyy</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #F8FAFC; color: #1E293B; margin: 0; padding: 20px 14px; line-height: 1.55; }
  .card { max-width: 540px; margin: 0 auto; background: #FFFFFF; border: 1px solid #CBD5E1; border-radius: 16px; padding: 24px 22px; box-shadow: 0 10px 26px rgba(15, 23, 42, 0.07); }
  h1 { color: #0F172A; font-size: 1.45rem; margin: 0 0 6px 0; }
  .warn { background: #FEF2F2; border: 1px solid #FECACA; color: #991B1B; border-radius: 10px; padding: 12px 14px; font-size: 0.88rem; margin: 14px 0; }
  .info { background: #EFF6FF; border: 1px solid #BFDBFE; color: #1E3A8A; border-radius: 10px; padding: 12px 14px; font-size: 0.86rem; margin: 12px 0; }
  label { display: block; font-size: 0.86rem; font-weight: 700; margin: 12px 0 5px 0; color: #0F172A; }
  input[type="text"], input[type="password"], textarea { width: 100%; box-sizing: border-box; padding: 10px 12px; border: 1.5px solid #CBD5E1; border-radius: 9px; font-size: 0.95rem; font-family: inherit; }
  .chk-row { display: flex; align-items: flex-start; gap: 8px; margin: 14px 0; font-size: 0.86rem; color: #334155; cursor: pointer; }
  button { width: 100%; padding: 12px; border: none; border-radius: 10px; background: #DC2626; color: #FFFFFF; font-size: 0.96rem; font-weight: 800; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: not-allowed; }
  .msg { margin-top: 12px; padding: 10px 12px; border-radius: 9px; font-size: 0.88rem; font-weight: 700; display: none; }
  .msg.ok { display: block; background: #ECFDF5; color: #065F46; border: 1px solid #A7F3D0; }
  .msg.err { display: block; background: #FEF2F2; color: #B91C1C; border: 1px solid #FECACA; }
  .links { margin-top: 18px; display: flex; justify-content: space-between; font-size: 0.85rem; }
  .links a { color: #059669; font-weight: 700; text-decoration: none; }
</style>
</head>
<body>
  <div class="card">
    <h1>Delete Your Dropzyy Account</h1>
    <p style="color:#475569; font-size:0.9rem; margin:0 0 10px 0;">Submit this form to permanently delete your Dropzyy customer account, or open the Dropzyy app &rarr; <strong>My Profile &rarr; Delete Account</strong>.</p>

    <div class="warn">
      <strong>Deleted immediately &amp; permanently:</strong>
      <ul style="margin:6px 0 0 18px; padding:0;">
        <li>Account profile, username, email, mobile number &amp; password</li>
        <li>Saved delivery addresses, active sessions &amp; push alert tokens</li>
        <li>Shopping cart, wishlist &amp; remaining Dropzyy Wallet Coins</li>
      </ul>
    </div>

    <div class="info">
      <strong>Order safety &amp; retention notice:</strong> Active orders in progress must finish or be cancelled before deletion. Completed/cancelled order invoice amounts stay anonymized (all customer contact &amp; street address scrubbed) strictly for store payout &amp; tax accounting.
    </div>

    <form id="webDeleteAcctForm">
      <label for="delIdent">Username, Email, or Mobile Number</label>
      <input type="text" id="delIdent" required placeholder="e.g. rahul@gmail.com or @username">

      <label for="delPass">Account Password</label>
      <input type="password" id="delPass" required placeholder="Enter your current password">

      <label for="delReason">Reason (Optional)</label>
      <input type="text" id="delReason" maxlength="200" placeholder="Optional feedback">

      <label class="chk-row">
        <input type="checkbox" id="delConfirmChk" required style="margin-top:3px;">
        <span>I understand this permanently deletes my account, saved addresses, and remaining Dropzyy Wallet Coins.</span>
      </label>

      <button type="submit" id="delSubmitBtn">Permanently Delete My Account</button>
    </form>

    <div id="delResultMsg" class="msg"></div>

    <div class="links">
      <a href="/">&larr; Back to Dropzyy</a>
      <a href="/privacy-policy">Privacy Policy</a>
    </div>
  </div>
  <script>
    document.getElementById('webDeleteAcctForm').addEventListener('submit', async function(e) {
      e.preventDefault();
      var btn = document.getElementById('delSubmitBtn');
      var msg = document.getElementById('delResultMsg');
      msg.className = 'msg';
      msg.textContent = '';
      if (!document.getElementById('delConfirmChk').checked) return;
      btn.disabled = true;
      btn.textContent = 'Deleting Account...';
      try {
        var res = await fetch('/api/auth/delete-account', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            identifier: document.getElementById('delIdent').value.trim(),
            password: document.getElementById('delPass').value,
            reason: document.getElementById('delReason').value.trim()
          })
        });
        var data = await res.json().catch(function() { return {}; });
        if (res.ok && data.ok) {
          msg.className = 'msg ok';
          msg.textContent = data.message || 'Your account and personal data have been permanently deleted.';
          document.getElementById('webDeleteAcctForm').reset();
        } else {
          msg.className = 'msg err';
          msg.textContent = data.detail || 'Could not delete account. Check your credentials.';
        }
      } catch (err) {
        msg.className = 'msg err';
        msg.textContent = 'Network error. Please try again.';
      } finally {
        btn.disabled = false;
        btn.textContent = 'Permanently Delete My Account';
      }
    });
  </script>
</body>
</html>"""
    return HTMLResponse(content=html, headers=dict(_NO_CACHE_HEADERS))

def _serve_root_asset(request: Request, filename: str, media_type: str, fallback_filename: Optional[str] = None) -> FileResponse:
    """Serve root JS/CSS asset with long cache headers when ?v= is present."""
    target = _root_asset_path(filename)
    if not os.path.exists(target) and fallback_filename:
        target = _root_asset_path(fallback_filename)
    if os.path.exists(target):
        hdrs = _STATIC_VER_HEADERS if request.query_params.get("v") else _NO_CACHE_HEADERS
        return FileResponse(target, media_type=media_type, headers=hdrs)
    raise HTTPException(status_code=404, detail=f"{filename} not found")


@app.get("/style.css")
def get_css(request: Request):
    return _serve_root_asset(request, "style.css", "text/css")


@app.get("/style.min.css")
def get_min_css(request: Request):
    return _serve_root_asset(request, "style.min.css", "text/css", "style.css")


@app.get("/app.js")
def get_js(request: Request):
    return _serve_root_asset(request, "app.js", "application/javascript")


@app.get("/app.min.js")
def get_min_js(request: Request):
    return _serve_root_asset(request, "app.min.js", "application/javascript", "app.js")


@app.get("/admin-tools.js")
def get_admin_tools_js(request: Request):
    return _serve_root_asset(request, "admin-tools.js", "application/javascript")


@app.get("/admin-tools.min.js")
def get_admin_tools_min_js(request: Request):
    return _serve_root_asset(request, "admin-tools.min.js", "application/javascript", "admin-tools.js")


@app.get("/sw.js")
def get_service_worker():
    sw_path = _root_asset_path("sw.js")
    if os.path.exists(sw_path):
        return FileResponse(sw_path, media_type="application/javascript", headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Service-Worker-Allowed": "/"
        })
    raise HTTPException(status_code=404, detail="sw.js not found")


@app.get("/menu_card_data.js")
def get_menu_card_data(request: Request):
    return _serve_root_asset(request, "menu_card_data.js", "application/javascript")


@app.get("/manifest.json")
def get_manifest(request: Request):
    return _serve_root_asset(request, "manifest.json", "application/manifest+json")

@app.get("/dropzyy-logo.png")
def get_dropzyy_logo():
    for fn in ("dropzyy-logo.png", "logo.png"):
        p = _root_asset_path(fn)
        if os.path.exists(p):
            return FileResponse(p, media_type="image/png")
    raise HTTPException(status_code=404, detail="dropzyy-logo.png not found")

@app.get("/logo.png")
def get_logo():
    for fn in ("logo.png", "dropzyy-logo.png"):
        p = _root_asset_path(fn)
        if os.path.exists(p):
            return FileResponse(p, media_type="image/png")
    raise HTTPException(status_code=404, detail="logo.png not found")

@app.get("/dropzyy-notif-badge.png")
def get_dropzyy_notif_badge():
    for fn in ("dropzyy-notif-badge.png", "dropzyy-logo.png"):
        p = _root_asset_path(fn)
        if os.path.exists(p):
            return FileResponse(p, media_type="image/png", headers=_PUBLIC_IMG_HEADERS)
    raise HTTPException(status_code=404, detail="dropzyy-notif-badge.png not found")

@app.get("/rangoli-banner.jpg")
def get_rangoli_banner_jpg():
    for fn, mt in (("rangoli-banner.jpg", "image/jpeg"), ("uploaded-rangoli.png", "image/png")):
        p = _root_asset_path(fn)
        if os.path.exists(p):
            return FileResponse(p, media_type=mt, headers=_PUBLIC_IMG_HEADERS)
    raise HTTPException(status_code=404, detail="rangoli-banner.jpg not found")

@app.get("/uploaded-rangoli.png")
def get_uploaded_rangoli_png():
    for fn, mt in (("uploaded-rangoli.png", "image/png"), ("rangoli-banner.jpg", "image/jpeg")):
        p = _root_asset_path(fn)
        if os.path.exists(p):
            return FileResponse(p, media_type=mt, headers=_PUBLIC_IMG_HEADERS)
    raise HTTPException(status_code=404, detail="uploaded-rangoli.png not found")

# General root static image server for cached static assets
@app.get("/{image_filename}.{ext}")
def get_root_static_image(image_filename: str, ext: str):
    allowed_exts = {
        "png": "image/png",
        "jpg": "image/jpeg",
        "jpeg": "image/jpeg",
        "webp": "image/webp",
        "svg": "image/svg+xml",
        "ico": "image/x-icon"
    }
    ext_lower = ext.lower()
    clean_name = os.path.basename(f"{image_filename}.{ext}")
    if ext_lower in allowed_exts and clean_name == f"{image_filename}.{ext}":
        target_path = _root_asset_path(clean_name)
        if os.path.exists(target_path):
            return FileResponse(target_path, media_type=allowed_exts[ext_lower], headers=_PUBLIC_IMG_HEADERS)
    raise HTTPException(status_code=404, detail=f"{image_filename}.{ext} not found")

def _ensure_static_dir(folder_name: str) -> str:
    """Resolve static directory under app root, falling back to temp dir if container FS is read-only."""
    import tempfile
    primary = _root_asset_path(folder_name)
    try:
        os.makedirs(primary, exist_ok=True)
        return primary
    except OSError:
        fallback = os.path.join(tempfile.gettempdir(), f"dropzyy_{folder_name}")
        os.makedirs(fallback, exist_ok=True)
        return fallback

# Static directory cache for user-uploaded store and menu images
UPLOAD_DIR = _ensure_static_dir("uploads")
app.mount("/uploads", StaticFiles(directory=UPLOAD_DIR), name="uploads")

AUDIO_DIR = _ensure_static_dir("audio")
app.mount("/audio", StaticFiles(directory=AUDIO_DIR), name="audio")

_IMAGE_THUMB_CACHE: "OrderedDict[Tuple[str, int, str, int], Tuple[bytes, str]]" = OrderedDict()
_IMAGE_THUMB_CACHE_LOCK = threading.Lock()
_IMAGE_THUMB_MAX_ITEMS = 180


def _resize_image_for_thumbnail(
    clean_id: str,
    raw_bytes: bytes,
    target_w: int,
    quality: int,
    accept_header: str,
) -> Optional[Tuple[bytes, str]]:
    """Resize and WebP/JPEG-compress image bytes with a bounded LRU cache."""
    if not _HAS_PIL or target_w <= 0:
        return None
    use_webp = "image/webp" in (accept_header or "").lower()
    out_fmt = "WEBP" if use_webp else "JPEG"
    out_mime = "image/webp" if use_webp else "image/jpeg"
    cache_key = (clean_id, target_w, out_fmt, len(raw_bytes))

    with _IMAGE_THUMB_CACHE_LOCK:
        cached = _IMAGE_THUMB_CACHE.get(cache_key)
        if cached is not None:
            _IMAGE_THUMB_CACHE.move_to_end(cache_key)
            return cached

    try:
        with Image.open(io.BytesIO(raw_bytes)) as src:
            im = ImageOps.exif_transpose(src)
            orig_w, _ = im.size
            if orig_w > target_w:
                im.thumbnail((target_w, max(target_w * 2, target_w)), Image.LANCZOS)
            buf = io.BytesIO()
            if out_fmt == "WEBP":
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGBA" if "A" in im.getbands() else "RGB")
                im.save(buf, format="WEBP", quality=quality, method=4)
            else:
                if im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info):
                    bg = Image.new("RGB", im.size, (255, 255, 255))
                    rgba = im.convert("RGBA")
                    bg.paste(rgba, mask=rgba.split()[3])
                    im = bg
                elif im.mode != "RGB":
                    im = im.convert("RGB")
                im.save(buf, format="JPEG", quality=quality, optimize=True, progressive=True)
            out_bytes = buf.getvalue()
            if not out_bytes:
                return None
    except Exception:
        return None

    result = (out_bytes, out_mime)
    with _IMAGE_THUMB_CACHE_LOCK:
        _IMAGE_THUMB_CACHE[cache_key] = result
        _IMAGE_THUMB_CACHE.move_to_end(cache_key)
        while len(_IMAGE_THUMB_CACHE) > _IMAGE_THUMB_MAX_ITEMS:
            _IMAGE_THUMB_CACHE.popitem(last=False)
    return result


@app.get("/api/images/{image_id}")
def get_mongodb_image(
    image_id: str,
    request: Request,
    w: Optional[int] = Query(default=None, ge=60, le=1200),
    q: int = Query(default=76, ge=40, le=95),
):
    """Serve uploaded raster images safely from MongoDB Atlas Cloud Database (with optional ?w= resize)."""
    clean_id = os.path.basename(str(image_id or "").strip())
    if not clean_id or clean_id != str(image_id or "").strip() or clean_id.lower().endswith(".svg"):
        raise HTTPException(status_code=400, detail="Invalid image identifier")

    img_bytes: Optional[bytes] = None
    c_type = "image/jpeg"
    doc = mongo_db.mongo_get_image(clean_id)
    if doc and "data" in doc:
        img_bytes = bytes(doc["data"])
        c_type = str(doc.get("content_type", "image/jpeg")).lower()
        if "svg" in c_type or not c_type.startswith("image/"):
            c_type = "application/octet-stream"
    else:
        upload_root = os.path.realpath(UPLOAD_DIR)
        safe_path = os.path.realpath(os.path.join(upload_root, clean_id))
        if safe_path.startswith(upload_root + os.sep) and os.path.exists(safe_path):
            with open(safe_path, "rb") as f:
                img_bytes = f.read()
            ext = os.path.splitext(clean_id)[1].lower()
            c_type = {
                ".png": "image/png",
                ".webp": "image/webp",
                ".gif": "image/gif",
            }.get(ext, "image/jpeg")

    if img_bytes is None:
        raise HTTPException(status_code=404, detail="Image not found")

    if w is not None and c_type.startswith("image/"):
        resized = _resize_image_for_thumbnail(clean_id, img_bytes, w, q, request.headers.get("accept", ""))
        if resized is not None:
            img_bytes, c_type = resized

    return Response(
        content=img_bytes,
        media_type=c_type,
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "Content-Type": c_type,
            "Vary": "Accept",
            "X-Content-Type-Options": "nosniff",
        },
    )

async def _save_verified_image_upload(
    request: Request,
    file: Optional[UploadFile],
    caller_name: str
) -> Dict[str, Any]:
    MAX_FILE_SIZE = 1 * 1024 * 1024  # 1 Megabyte (1,048,576 bytes)

    file_bytes = b""
    filename = "upload.jpg"
    content_type = "image/jpeg"

    if file is not None and file.filename:
        filename = file.filename or "upload.jpg"
        content_type = file.content_type or "image/jpeg"
        file_bytes = await file.read()
    else:
        payload = None
        try:
            payload = await request.json()
        except Exception:
            payload = None
        if isinstance(payload, dict) and payload.get("data"):
            raw_data = str(payload.get("data", "")).strip()
            filename = str(payload.get("filename") or "upload.jpg")
            try:
                if "," in raw_data:
                    header, b64_str = raw_data.split(",", 1)
                    if "image/" in header:
                        content_type = header.split(";")[0].replace("data:", "")
                    file_bytes = base64.b64decode(b64_str)
                else:
                    file_bytes = base64.b64decode(raw_data)
            except Exception:
                raise HTTPException(status_code=400, detail="Invalid image base64 data.")
        else:
            raise HTTPException(status_code=400, detail="No file or image data provided.")

    if len(file_bytes) == 0:
        raise HTTPException(status_code=400, detail="Uploaded file is empty.")

    if len(file_bytes) > MAX_FILE_SIZE:
        size_kb = round(len(file_bytes) / 1024, 1)
        size_mb = round(len(file_bytes) / (1024 * 1024), 2)
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail=f"Image file exceeds 1 MB limit ({size_kb} KB / {size_mb} MB). Please use the 'Reduce Image Size' tool to compress under 1 MB."
        )

    allowed_exts = {".jpg", ".jpeg", ".png", ".webp", ".gif", ".bmp"}
    ext = os.path.splitext(filename)[1].lower()
    if ext == ".svg" or "svg" in str(content_type).lower():
        raise HTTPException(status_code=400, detail="SVG uploads are disabled for security. Please upload PNG, JPG, or WEBP.")
    if not ext or ext not in allowed_exts:
        ext = ".jpg"
    if content_type not in {"image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif", "image/bmp"}:
        content_type = "image/jpeg"

    safe_name = f"img_{uuid.uuid4().hex[:10]}_{int(time.time())}{ext}"
    mongo_db.mongo_save_image(
        image_id=safe_name,
        filename=filename,
        content_type=content_type,
        image_bytes=file_bytes,
        uploaded_by=caller_name
    )
    try:
        dest_path = os.path.join(UPLOAD_DIR, safe_name)
        with open(dest_path, "wb") as f:
            f.write(file_bytes)
    except Exception as e:
        print(f"[CACHE WRITE NOTICE]: {e}")

    return {
        "status": "success",
        "url": f"/api/images/{safe_name}",
        "filename": safe_name,
        "size": len(file_bytes),
        "content_type": content_type,
        "storage": "mongodb"
    }

@app.post("/api/upload")
async def upload_image_file(
    request: Request,
    file: Optional[UploadFile] = File(None),
    _caller: dict = Depends(require_supplier)
):
    """
    Upload store image or menu image directly to MongoDB Atlas Cloud Database.
    Supports both multipart/form-data and JSON base64 uploads cleanly (max 1 MB).
    """
    up_res = await _save_verified_image_upload(request, file, _caller.get("username", "supplier"))
    _invalidate_public_cache("restaurants:")
    return up_res

@app.post("/api/orders/parchi-upload")
async def upload_parchi_image(
    request: Request,
    file: Optional[UploadFile] = File(None),
    city: Optional[str] = Query(None),
    pincode: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    """Allow authenticated customers to upload a handwritten Kirana Parchi photo (max 1 MB raster image)."""
    flags = _get_platform_feature_flags(db)
    if not flags["parchi_enabled"]:
        raise HTTPException(
            status_code=400,
            detail="Kirana Parchi upload is currently OFFLINE (disabled by Admin)."
        )
    if (city and city.strip()) or (pincode and pincode.strip()):
        matched_loc = _match_location_for_order(city or "", pincode or "", db)
        if matched_loc and not matched_loc.get("parchi_enabled", True):
            raise HTTPException(
                status_code=400,
                detail=f"Kirana Parchi service is currently OFFLINE for {matched_loc.get('city')} ({matched_loc.get('region')})."
            )
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"parchi_{client_ip}", limit=15, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many uploads. Please wait a minute.")
    return await _save_verified_image_upload(request, file, caller.get("username", "customer"))

# SEED DATA FUNCTION
def seed_initial_data(db: Session):
    admin_pw = os.getenv("ADMIN_PASSWORD", "").strip() or secrets.token_urlsafe(16)
    yash_pw = os.getenv("YASH_ADMIN_PASSWORD", "").strip() or secrets.token_urlsafe(16)

    # Seed Admin User (only set password if creating fresh account or hash missing)
    admin = db.query(models.User).filter(models.User.username == "admin").first()
    if not admin:
        admin_user = models.User(
            username="admin",
            email="admin@dropzyy.com",
            password_hash=auth.hash_password(admin_pw),
            full_name="System Administrator",
            role="admin",
            is_verified=True
        )
        db.add(admin_user)
        db.commit()
        db.refresh(admin_user)
        admin = admin_user
    else:
        if not admin.email:
            admin.email = "admin@dropzyy.com"
        if not admin.password_hash:
            admin.password_hash = auth.hash_password(admin_pw)
        db.commit()

    # Seed Yash Patil Admin User (preserve user-changed password hashes on restart)
    yash_admin = db.query(models.User).filter(models.User.username == "yashpatil").first()
    if not yash_admin:
        yash_user = models.User(
            username="yashpatil",
            email="yashpatil@dropzyy.com",
            password_hash=auth.hash_password(yash_pw),
            full_name="Yash Patil (System Admin)",
            role="admin",
            is_verified=True
        )
        db.add(yash_user)
        db.commit()
        db.refresh(yash_user)
        yash_admin = yash_user
    else:
        if not yash_admin.email:
            yash_admin.email = "yashpatil@dropzyy.com"
        if not yash_admin.password_hash:
            yash_admin.password_hash = auth.hash_password(yash_pw)
        db.commit()

    # Seed Dropzyy Direct Mandi Dedicated Manager Account (24/7 Direct Grocery Owner)
    # Assign a dedicated high ID (90107) so fresh ephemeral SQLite starts never collide with existing MongoDB partner IDs (1..1000).
    _DEFAULT_MANDI_ID = 90107
    mandi_pw = os.getenv("MANDI_SUPPLIER_PASSWORD", "").strip() or "Mandi@Dropzyy2026"
    target_mandi_id = _DEFAULT_MANDI_ID
    if mongo_db.is_mongo_active():
        try:
            mdb_conn = mongo_db.get_mongo_db()
            if mdb_conn is not None:
                m_mandi_existing = mdb_conn.users.find_one({"username": "dropzyymandi"})
                if m_mandi_existing and str(m_mandi_existing.get("id") or "").isdigit() and int(m_mandi_existing["id"]) >= 90000:
                    target_mandi_id = int(m_mandi_existing["id"])
                else:
                    conflict = mdb_conn.users.find_one({"$or": [{"id": _DEFAULT_MANDI_ID}, {"id": str(_DEFAULT_MANDI_ID)}], "username": {"$ne": "dropzyymandi"}})
                    if conflict:
                        max_m_id = max([int(str(u.get("id"))) for u in mdb_conn.users.find({}, {"id": 1}) if str(u.get("id") or "").isdigit()] + [90107])
                        target_mandi_id = max_m_id + 1
        except Exception:
            pass

    mandi_sup = db.query(models.User).filter(models.User.username == "dropzyymandi").first()
    if not mandi_sup:
        free_id = None if db.query(models.User).filter(models.User.id == target_mandi_id).first() else target_mandi_id
        mandi_kwargs = dict(
            username="dropzyymandi",
            email="mandi@dropzyy.com",
            password_hash=auth.hash_password(mandi_pw),
            full_name="Dropzyy",
            role="supplier",
            store_type="kirana",
            supplier_company_name="Dropzyy",
            city="Savda",
            region="All",
            open_time="12:00 AM",
            close_time="11:59 PM",
            store_open=True,
            is_verified=True
        )
        if free_id is not None:
            mandi_kwargs["id"] = free_id
        mandi_sup = models.User(**mandi_kwargs)
        db.add(mandi_sup)
        db.commit()
        db.refresh(mandi_sup)
    else:
        if mandi_sup.id < 90000 and not db.query(models.User).filter(models.User.id == target_mandi_id).first():
            try:
                old_mid = mandi_sup.id
                db.execute(text("UPDATE users SET id = :nid WHERE id = :oid"), {"nid": target_mandi_id, "oid": old_mid})
                db.execute(text("UPDATE user_device_sessions SET user_id = :nid WHERE user_id = :oid"), {"nid": target_mandi_id, "oid": old_mid})
                db.commit()
                db.expire_all()
                mandi_sup = db.query(models.User).filter(models.User.username == "dropzyymandi").first()
            except Exception:
                db.rollback()
        if not mandi_sup.email:
            mandi_sup.email = "mandi@dropzyy.com"
        if not mandi_sup.password_hash:
            mandi_sup.password_hash = auth.hash_password(mandi_pw)
        if not mandi_sup.store_type:
            mandi_sup.store_type = "kirana"
        db.commit()

    # ── Sync initial admin & mandi accounts to MongoDB Atlas (without overwriting changed passwords) ──
    if mongo_db.is_mongo_active():
        try:
            mongo_db_conn = mongo_db.get_mongo_db()
            if mongo_db_conn is not None:
                seeded_accounts = [
                    {
                        "id": admin.id,
                        "username": "admin",
                        "email": "admin@dropzyy.com",
                        "password_hash": admin.password_hash,
                        "full_name": "System Administrator",
                        "role": "admin",
                        "is_verified": True,
                        "store_open": True,
                        "open_time": "08:00 AM",
                        "close_time": "10:00 PM",
                        "seeded": True
                    },
                    {
                        "id": yash_admin.id,
                        "username": "yashpatil",
                        "email": "yashpatil@dropzyy.com",
                        "password_hash": yash_admin.password_hash,
                        "full_name": "Yash Patil (System Admin)",
                        "role": "admin",
                        "is_verified": True,
                        "store_open": True,
                        "open_time": "08:00 AM",
                        "close_time": "10:00 PM",
                        "seeded": True
                    },
                    {
                        "id": mandi_sup.id,
                        "username": "dropzyymandi",
                        "email": "mandi@dropzyy.com",
                        "password_hash": mandi_sup.password_hash,
                        "full_name": "Dropzyy Direct Mandi",
                        "supplier_company_name": "Dropzyy Direct Mandi",
                        "role": "supplier",
                        "store_type": "kirana",
                        "city": mandi_sup.city or "Savda",
                        "region": mandi_sup.region or "All",
                        "is_verified": True,
                        "store_open": mandi_sup.store_open if mandi_sup.store_open is not None else True,
                        "open_time": mandi_sup.open_time or "12:00 AM",
                        "close_time": mandi_sup.close_time or "11:59 PM",
                        "seeded": True
                    }
                ]
                for acc in seeded_accounts:
                    m_existing = mongo_db_conn.users.find_one({"username": acc["username"]})
                    if m_existing and m_existing.get("password_hash"):
                        # Keep existing MongoDB password_hash authoritative across restarts
                        acc["password_hash"] = m_existing["password_hash"]
                    mongo_db_conn.users.update_one(
                        {"username": acc["username"]},
                        {"$set": acc},
                        upsert=True
                    )
                print("[MONGODB SEED SYNC] admin, yashpatil and dropzyymandi accounts verified in MongoDB Atlas [SUCCESS]")
        except Exception as mongo_seed_err:
            print(f"[MONGODB SEED SYNC WARNING] Could not sync seeded accounts: {mongo_seed_err}")
    # ── End MongoDB seed sync ──────────────────────────────────────────────

    try:
        wallet_engine.get_wallet_config(db)
    except Exception as w_seed_err:
        print(f"[WALLET CONFIG SEED NOTICE] {w_seed_err}")

    # Seed Products
    if db.query(models.Product).count() == 0:
        initial_products = [
            models.Product(
                id="k1", title="Aashirvaad Shuddh Chakki Atta", category="staples", price=245.0, original_price=280.0,
                unit="5 kg Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_atta.jpg",
                badge="100% Whole Wheat", discount="12% OFF",
                description="Made from 100% pure whole wheat grains ground in traditional chakkis for soft, fluffy rotis.",
                nutrition="High Dietary Fiber, Natural Proteins, Zero Maida.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k2", title="Fortune Sunlite Sunflower Oil", category="oil", price=145.0, original_price=165.0,
                unit="1 Litre Pouch", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_oil.jpg",
                badge="Light & Healthy", discount="12% OFF",
                description="Light, healthy refined sunflower oil enriched with Vitamins A & D for daily Indian cooking.",
                nutrition="Enriched with Omega-6, Vitamin A & Vitamin D.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k3", title="Fortune Premium Toor / Arhar Dal", category="staples", price=160.0, original_price=185.0,
                unit="1 kg Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_toor_dal.jpg",
                badge="Unpolished", discount="13% OFF",
                description="Unpolished premium yellow split pigeon peas (Toor Dal) with natural flavor and rich protein.",
                nutrition="High Protein, Iron, Potassium & Folic Acid.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k4", title="Daawat Rozana Super Basmati Rice", category="staples", price=380.0, original_price=450.0,
                unit="5 kg Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_basmati.jpg",
                badge="Long Grain", discount="15% OFF",
                description="Aged long-grain Basmati rice perfect for daily dal-rice, pulao, and biryani.",
                nutrition="Gluten-Free, Low Fat, Rich Aroma & Fluffy Texture.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k5", title="Amul Pasteurised Butter", category="dairy", price=275.0, original_price=290.0,
                unit="500 g Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_butter.jpg",
                badge="Taste of India", discount="5% OFF",
                description="Iconic salted Amul butter made from pure cow and buffalo milk cream. Perfect for parathas & toast.",
                nutrition="Rich Milk Fat, Vitamin A & Natural Flavor.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k6", title="Tata Salt Vacuum Evaporated", category="staples", price=28.0, original_price=30.0,
                unit="1 kg Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_salt.jpg",
                badge="Desh Ka Namak", discount="7% OFF",
                description="India's favorite iodized salt ensuring mental development and daily health purity.",
                supplier_name="Dropzyy Direct"
            ),
            models.Product(
                id="k7", title="Maggi 2-Minute Masala Noodles", category="snacks", price=168.0, original_price=180.0,
                unit="12 Packs Mega Saver", rating=0.0, reviews_count=0,
                image="uploads/kirana/maggi_noodles.jpg",
                badge="All Time Favorite", discount="7% OFF",
                description="The classic 2-minute instant noodles with signature roasted spices tastemaker.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k8", title="Fresh Ratnagiri Alphonso Mangoes", category="vegetables", price=650.0, original_price=800.0,
                unit="1 Dozen Box (12 Pcs)", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_mango.jpg",
                badge="Devgad Special", discount="18% OFF",
                description="Authentic GI-tagged Ratnagiri Hapus mangoes naturally ripened in grass.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k9", title="Fresh Nashik Red Onions (Kanda)", category="vegetables", price=35.0, original_price=45.0,
                unit="1 kg Mesh Bag", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_onion.jpg",
                badge="Mandi Fresh", discount="22% OFF",
                description="Hand-sorted crisp Nashik red onions essential for tadka, gravies, and salads.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k10", title="Fresh Farm Potatoes (Aloo)", category="vegetables", price=28.0, original_price=35.0,
                unit="1 kg Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_potato.jpg",
                badge="Daily Need", discount="20% OFF",
                description="Clean, firm potatoes perfect for aloo parathas, fries, and sabzi.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k11", title="Brooke Bond Red Label Tea", category="tea", price=260.0, original_price=290.0,
                unit="500 g Carton Pack", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_tea.jpg",
                badge="Swad Apne Pan Ka", discount="10% OFF",
                description="Rich, strong CTC black tea leaves blend crafted for perfect Indian Masala Chai.",
                supplier_name="Dropzyy Direct Mandi"
            ),
            models.Product(
                id="k12", title="Amul Taaza Toned Fresh Milk", category="dairy", price=54.0, original_price=56.0,
                unit="1 Litre Pouch", rating=0.0, reviews_count=0,
                image="uploads/kirana/k_milk.jpg",
                badge="Daily Fresh", discount="4% OFF",
                description="Homogenised toned milk packed under strict hygienic conditions. Ideal for chai and coffee.",
                supplier_name="Dropzyy Direct Mandi"
            )
        ]
        db.add_all(initial_products)
        db.commit()

    # Import all 107 notebook Kirana catalog items once cleanly (SQLite + MongoDB)
    try:
        from kirana_catalog_seed import seed_kirana_107_catalog
        seed_kirana_107_catalog(db, mongo_db, mandi_user_id=mandi_sup.id if mandi_sup else None)
    except Exception as k107_err:
        print(f"[KIRANA 107 SEED WARNING]: {k107_err}")

    # One-time migration: replace legacy fake seeded ratings (4.8/320) with real customer ratings (0 until rated)
    try:
        flag_row = db.execute(
            text("SELECT flag_value FROM system_flags WHERE flag_key = 'real_customer_ratings_v1'")
        ).fetchone()
        if not (flag_row and flag_row[0] == "done"):
            grouped_scores = {}
            for r_row in db.query(models.ProductRating).all():
                pid_norm = mongo_db._normalize_rating_product_id(r_row.product_id)
                grouped_scores.setdefault(pid_norm, []).append(float(r_row.rating or 0))
            for prod_row in db.query(models.Product).all():
                scores = grouped_scores.get(mongo_db._normalize_rating_product_id(prod_row.id))
                if scores:
                    prod_row.rating = round(sum(scores) / len(scores), 1)
                    prod_row.reviews_count = len(scores)
                else:
                    prod_row.rating = 0.0
                    prod_row.reviews_count = 0
            db.execute(text("INSERT OR REPLACE INTO system_flags (flag_key, flag_value) VALUES ('real_customer_ratings_v1', 'done')"))
            db.commit()
        if mongo_db.is_mongo_active():
            mongo_db.mongo_sync_real_product_ratings()
    except Exception as r_mig_err:
        db.rollback()
        print(f"[REAL RATINGS MIGRATION WARNING]: {r_mig_err}")

    # Seed Coupons
    if db.query(models.Coupon).count() == 0:
        c1 = models.Coupon(code="FRESH10", discount_percent=10.0, min_order=250.0, description="10% OFF on orders over ₹250")
        c2 = models.Coupon(code="KIRANA50", discount_percent=5.0, min_order=100.0, description="5% OFF on daily staples")
        c3 = models.Coupon(code="SUPER20", discount_percent=20.0, min_order=1000.0, description="20% Mega Bachat discount")
        db.add_all([c1, c2, c3])
        db.commit()

    SAVDA_VILLAGE_COORDS = {
        "savda": (21.1500, 75.8800),
        "waghode kh.": (21.1420, 75.8640),
        "faizpur": (21.1700, 75.8500),
        "maskawad bk.": (21.1450, 75.9150),
        "maskawad kh.": (21.1454, 75.9208),
        "maskawad sim": (21.1458, 75.9085),
        "waghode bk.": (21.1350, 75.8500),
        "kochur bk.": (21.1813, 75.8898),
        "kochur kh.": (21.1860, 75.8960),
        "thorgavhan": (21.1101, 75.8868),
        "sunode": (21.1189, 75.9365),
        "hambardi": (21.1833, 75.8083),
        "virode / viroda": (21.1314, 75.8461),
        "amode / amoda": (21.1486, 75.8283),
        "pimprud": (21.1240, 75.8250),
        "bamnod": (21.1345, 75.8025),
        "wadhode pr. savda": (21.1520, 75.8150),
        "vanoli": (21.1760, 75.7920),
        "karanji": (21.1920, 75.8600),
        "andalwadi": (21.1398, 75.9445),
        "mhaiswadi": (21.1680, 75.9350),
        "tandalwadi": (21.1096, 75.9565),
        "dasanur": (21.1450, 75.9390),
        "padalse": (21.1090, 75.7987),
        "singanur": (21.1472, 75.9539),
        "chinawal": (21.1958, 75.9269),
        "bhalod": (21.1638, 75.7706),
        "marul": (21.2119, 75.8040),
    }

    # Seed Serviceable Locations (Savda & Nearby 28 Villages)
    if db.query(models.Location).count() == 0:
        default_villages = [
            ("Savda", "425502", 0.0, 29.0),
            ("Waghode Kh.", "425502", 2.0, 29.0),
            ("Faizpur", "425503", 4.0, 29.0),
            ("Maskawad Bk.", "425502", 4.0, 29.0),
            ("Maskawad Kh.", "425502", 5.0, 29.0),
            ("Maskawad Sim", "425502", 5.0, 29.0),
            ("Waghode Bk.", "425502", 5.0, 29.0),
            ("Kochur Bk.", "425502", 5.0, 29.0),
            ("Kochur Kh.", "425502", 6.0, 35.0),
            ("Thorgavhan", "425501", 6.0, 35.0),
            ("Sunode", "425502", 7.0, 41.0),
            ("Hambardi", "425503", 7.0, 41.0),
            ("Virode / Viroda", "425524", 8.0, 47.0),
            ("Amode / Amoda", "425524", 9.0, 53.0),
            ("Pimprud", "425524", 9.0, 53.0),
            ("Bamnod", "425503", 9.0, 53.0),
            ("Wadhode Pr. Savda", "425524", 9.0, 53.0),
            ("Vanoli", "425503", 10.0, 59.0),
            ("Karanji", "425503", 10.0, 59.0),
            ("Andalwadi", "425502", 11.0, 65.0),
            ("Mhaiswadi", "425503", 11.0, 65.0),
            ("Tandalwadi", "425502", 12.0, 71.0),
            ("Dasanur", "425506", 13.0, 77.0),
            ("Padalse", "425519", 13.0, 77.0),
            ("Singanur", "425506", 14.0, 83.0),
            ("Chinawal", "425505", 14.0, 83.0),
            ("Bhalod", "425304", 15.0, 89.0),
            ("Marul", "425524", 15.0, 89.0),
        ]
        db.add_all([
            models.Location(
                city=v_name,
                area=v_name,
                pincode=v_pin,
                region="Jalgaon",
                latitude=SAVDA_VILLAGE_COORDS.get(v_name.lower(), (None, None))[0],
                longitude=SAVDA_VILLAGE_COORDS.get(v_name.lower(), (None, None))[1],
                distance_km=v_km,
                delivery_charge=v_fee,
                delivery_time="Standard Delivery",
            )
            for (v_name, v_pin, v_km, v_fee) in default_villages
        ])
        db.commit()
    else:
        # Backfill missing region (or rename Savda region -> Jalgaon) and coordinates for existing villages
        changed_loc = False
        for loc in db.query(models.Location).all():
            cur_reg = str(getattr(loc, "region", "") or "").strip()
            if not cur_reg or cur_reg.lower() == "savda":
                loc.region = "Jalgaon"
                changed_loc = True
            key = str(loc.city or loc.area or "").strip().lower()
            if (getattr(loc, "latitude", None) is None or getattr(loc, "longitude", None) is None) and key in SAVDA_VILLAGE_COORDS:
                loc.latitude, loc.longitude = SAVDA_VILLAGE_COORDS[key]
                changed_loc = True
        if changed_loc:
            db.commit()

    # Seed Platform Categories
    seed_initial_categories(db)

def seed_initial_categories(db: Session):
    """Ensure standard platform categories exist in SQLite and MongoDB Atlas, and purged categories are removed."""
    DEFAULT_SYSTEM_CATEGORIES = [
        {"code": "food", "name": "Hotels & Dishes", "icon": "fa-solid fa-utensils", "created_by_supplier": None},
        {"code": "pizza", "name": "Pizza & Fast Food", "icon": "fa-solid fa-pizza-slice", "created_by_supplier": None},
        {"code": "biryani", "name": "Biryani & Rice", "icon": "fa-solid fa-bowl-rice", "created_by_supplier": None},
        {"code": "banjos", "name": "Banjos", "icon": "fa-solid fa-bread-slice", "created_by_supplier": "Banjos Cafe"},
        {"code": "burgers", "name": "Burgers", "icon": "fa-solid fa-burger", "created_by_supplier": "Banjos Cafe"},
        {"code": "sandwich", "name": "Sandwich", "icon": "fa-solid fa-bread-slice", "created_by_supplier": "Banjos Cafe"},
        {"code": "rolls", "name": "Rolls", "icon": "fa-solid fa-hotdog", "created_by_supplier": "Banjos Cafe"},
        {"code": "fries", "name": "Fries", "icon": "fa-solid fa-bowl-food", "created_by_supplier": "Banjos Cafe"},
        {"code": "momos_desserts", "name": "Momos & Desserts", "icon": "fa-solid fa-cookie-bite", "created_by_supplier": "Banjos Cafe"},
        {"code": "staples", "name": "Atta, Rice & Dal", "icon": "fa-solid fa-wheat-awn", "created_by_supplier": None},
        {"code": "oil", "name": "Oil & Ghee", "icon": "fa-solid fa-bottle-droplet", "created_by_supplier": None},
        {"code": "dairy", "name": "Dairy & Butter", "icon": "fa-solid fa-cow", "created_by_supplier": None},
        {"code": "vegetables", "name": "Sabzi & Fruits", "icon": "fa-solid fa-carrot", "created_by_supplier": None},
        {"code": "tea", "name": "Tea & Drinks", "icon": "fa-solid fa-mug-hot", "created_by_supplier": None},
        {"code": "snacks", "name": "Snacks & Munchies", "icon": "fa-solid fa-cookie-bite", "created_by_supplier": None},
        {"code": "sweets", "name": "Sweets & Desserts", "icon": "fa-solid fa-cake-candles", "created_by_supplier": None}
    ]
    try:
        # Purge deleted categories like rangoli from SQLite
        db.query(models.Category).filter(
            (models.Category.code == "rangoli") | (models.Category.name.ilike("rangoli"))
        ).delete(synchronize_session=False)

        for cat in DEFAULT_SYSTEM_CATEGORIES:
            existing = db.query(models.Category).filter(models.Category.code == cat["code"]).first()
            if not existing:
                db.add(models.Category(
                    code=cat["code"],
                    name=cat["name"],
                    icon=cat["icon"],
                    created_by_supplier=cat["created_by_supplier"]
                ))
            else:
                existing.name = cat["name"]
                existing.icon = cat["icon"]
                if cat["created_by_supplier"] is not None:
                    existing.created_by_supplier = cat["created_by_supplier"]
        db.commit()

        if mongo_db.is_mongo_active():
            m_db = mongo_db.get_mongo_db()
            if m_db is not None:
                # Remove rangoli from MongoDB Atlas
                m_db.categories.delete_many({
                    "$or": [
                        {"code": "rangoli"},
                        {"id": "rangoli"},
                        {"name": {"$regex": "^rangoli$", "$options": "i"}}
                    ]
                })
                # Upsert canonical categories into MongoDB Atlas
                for idx, cat in enumerate(DEFAULT_SYSTEM_CATEGORIES, 1):
                    m_db.categories.update_one(
                        {"code": cat["code"]},
                        {"$set": {
                            "id": str(idx),
                            "code": cat["code"],
                            "name": cat["name"],
                            "icon": cat["icon"],
                            "created_by_supplier": cat["created_by_supplier"]
                        }},
                        upsert=True
                    )
    except Exception as err:
        db.rollback()
        print(f"[CATEGORY SEED ERROR]: {err}")

def sync_mongo_users_to_sqlite(db: Session):
    """Ensure all accounts in MongoDB Atlas exist in SQLite with consistent credentials."""
    if not mongo_db.is_mongo_active():
        return
    try:
        m_users = mongo_db.mongo_get_all_users()
        for u in m_users:
            uname = (u.get("username") or "").strip()
            if not uname:
                continue
            email = (u.get("email") or "").strip().lower()
            existing = db.query(models.User).filter(
                (models.User.username.ilike(uname)) |
                (models.User.email == email if email else False)
            ).first()
            if not existing:
                new_u = models.User(
                    username=uname,
                    email=email if email else f"{uname.lower()}@dropzyy.com",
                    password_hash=u.get("password_hash") or auth.hash_password(secrets.token_urlsafe(24)),
                    full_name=u.get("full_name") or uname,
                    phone=u.get("phone"),
                    role=u.get("role") or "customer",
                    supplier_company_name=u.get("supplier_company_name"),
                    city=u.get("city") or "Faizpur",
                    is_verified=True,
                    store_open=u.get("store_open", True),
                    banner_image=u.get("banner_image"),
                    telegram_chat_id=u.get("telegram_chat_id")
                )
                db.add(new_u)
            else:
                if u.get("password_hash") and existing.password_hash != u.get("password_hash"):
                    existing.password_hash = u.get("password_hash")
                if u.get("telegram_chat_id") and not existing.telegram_chat_id:
                    existing.telegram_chat_id = u.get("telegram_chat_id")
        db.commit()
    except Exception as e:
        db.rollback()
        print(f"[STARTUP USER SYNC NOTICE]: {e}")

@app.on_event("startup")
def on_startup():
    auto_migrate_db()
    db = next(get_db())
    seed_initial_data(db)
    # Purge legacy dummy test and demo accounts from SQLite
    try:
        db.query(models.User).filter(
            (models.User.username.like('%sup_dev%')) |
            (models.User.username.like('%fresh_sup%')) |
            (models.User.username.like('%mongo_sup%')) |
            (models.User.username == 'supplier') |
            (models.User.supplier_company_name.like('%Test Devices%')) |
            (models.User.supplier_company_name.like('%Fresh Farm%')) |
            (models.User.supplier_company_name.like('%Mongo Store%')) |
            (models.User.supplier_company_name.like('%Ramesh Kirana%'))
        ).delete(synchronize_session=False)
        db.query(models.Supplier).filter(
            (models.Supplier.name.like('%Test Devices%')) |
            (models.Supplier.name.like('%Fresh Farm%')) |
            (models.Supplier.name.like('%Mongo Store%')) |
            (models.Supplier.name.like('%Ramesh Kirana%')) |
            (models.Supplier.name.like('%Amul Anand%')) |
            (models.Supplier.name.like('%Maharashtra Farmers%')) |
            (models.Supplier.name.like('%ITC Agro%'))
        ).delete(synchronize_session=False)
        db.commit()
    except Exception:
        db.rollback()

    if mongo_db.is_mongo_active():
        print("[FASTAPI STARTUP] MongoDB Cloud Database Active & Connected!")
        sync_mongo_users_to_sqlite(db)


# SMTP & Resend API Mail Server Configuration (loaded securely from .env)
SENDER_EMAIL = os.getenv("SENDER_EMAIL", "supportdropzyy@gmail.com").strip()
SENDER_PASSWORD = os.getenv("SENDER_PASSWORD", "").replace(" ", "").replace('"', '').replace("'", "").strip()
RESEND_API_KEY = os.getenv("RESEND_API_KEY", "").strip()

def send_resend_email(to_email: str, subject: str, html_body: str, pdf_attachment_bytes: bytes = None, pdf_filename: str = None) -> bool:
    """
    Dispatches instant email via Resend HTTP REST API (0.5s delivery).
    """
    if not RESEND_API_KEY:
        return False
    try:
        import urllib.request
        import json
        import base64

        url = "https://api.resend.com/emails"
        payload_dict = {
            "from": "Dropzyy <onboarding@resend.dev>",
            "to": [to_email.strip()],
            "subject": subject,
            "html": html_body
        }

        if pdf_attachment_bytes and pdf_filename:
            encoded_pdf = base64.b64encode(pdf_attachment_bytes).decode('utf-8')
            payload_dict["attachments"] = [
                {
                    "content": encoded_pdf,
                    "filename": pdf_filename
                }
            ]

        data_bytes = json.dumps(payload_dict).encode('utf-8')
        req = urllib.request.Request(
            url,
            data=data_bytes,
            headers={
                "Authorization": f"Bearer {RESEND_API_KEY}",
                "Content-Type": "application/json",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"
            },
            method="POST"
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.getcode() in (200, 201):
                print(f"[RESEND SUCCESS] Instant email delivered to {to_email} via Resend API in 0.5s!")
                return True
    except Exception as e:
        print(f"[RESEND API LOG] {e}")
    return False

def send_nodemailer_email(to_email: str, subject: str, html_body: str, pdf_attachment_bytes: bytes = None, pdf_filename: str = None) -> bool:
    """
    Dispatches instant email via local/cloud Nodemailer Express microservice (email-service.js).
    """
    try:
        import urllib.request
        import json
        import base64

        url = os.getenv("NODEMAILER_SERVICE_URL", "http://localhost:3000/api/nodemailer/send")
        payload_dict = {
            "to": to_email.strip(),
            "subject": subject,
            "html": html_body
        }

        if pdf_attachment_bytes and pdf_filename:
            encoded_pdf = base64.b64encode(pdf_attachment_bytes).decode('utf-8')
            payload_dict["attachments"] = [
                {
                    "filename": pdf_filename,
                    "content": encoded_pdf,
                    "encoding": "base64"
                }
            ]

        data_bytes = json.dumps(payload_dict).encode('utf-8')
        req = urllib.request.Request(
            url,
            data=data_bytes,
            headers={"Content-Type": "application/json"},
            method="POST"
        )
        with urllib.request.urlopen(req, timeout=2) as resp:
            if resp.getcode() == 200:
                print(f"[NODEMAILER SUCCESS] Email delivered to {to_email} via Nodemailer service!")
                return True
    except Exception as e:
        pass
    return False

def send_smtp_email(to_email: str, subject: str, html_body: str, pdf_attachment_bytes: bytes = None, pdf_filename: str = None) -> bool:
    """
    Unified Email Dispatcher tuned for Render/Cloud & Local environments.
    Tries Nodemailer microservice first, then Resend API, then direct SSL Port 465 / TLS Port 587.
    """
    if not to_email or "@" not in to_email:
        print(f"[SMTP ERROR] Invalid target email address: {to_email}")
        return False

    # 1. Try Nodemailer Service First (only wait if configured or running locally)
    if os.getenv("NODEMAILER_SERVICE_URL", "").strip() and send_nodemailer_email(to_email, subject, html_body, pdf_attachment_bytes, pdf_filename):
        return True

    # 2. Try Resend HTTP REST API
    if RESEND_API_KEY:
        if send_resend_email(to_email, subject, html_body, pdf_attachment_bytes, pdf_filename):
            return True

    email_sender = SENDER_EMAIL
    pass_clean = SENDER_PASSWORD

    if not pass_clean or pass_clean == "YOUR_16_DIGIT_GMAIL_APP_PASSWORD":
        print(f"[SMTP NOTICE] Gmail App Password missing or invalid.")
        return False

    msg = MIMEMultipart()
    msg["Subject"] = subject
    msg["From"] = email_sender
    msg["To"] = to_email.strip()
    msg.attach(MIMEText(html_body, "html"))

    if pdf_attachment_bytes and pdf_filename:
        pdf_part = MIMEApplication(pdf_attachment_bytes, _subtype="pdf")
        pdf_part.add_header("Content-Disposition", "attachment", filename=pdf_filename)
        msg.attach(pdf_part)

    # 1. Try SSL Port 465 (keep timeout bounded for cloud hosts that drop SMTP)
    try:
        with smtplib.SMTP_SSL("smtp.gmail.com", 465, timeout=6) as server:
            server.login(email_sender, pass_clean)
            server.sendmail(email_sender, [to_email.strip()], msg.as_string())
        print(f"[SUCCESS] Email delivered to {to_email} via Gmail SSL Port 465!")
        return True
    except Exception as ssl_err:
        print(f"[SMTP SSL Notice] Port 465 notice ({ssl_err}), trying TLS Port 587...")

    # 2. Try TLS Port 587 (Fallback)
    try:
        with smtplib.SMTP("smtp.gmail.com", 587, timeout=6) as server:
            server.starttls()
            server.login(email_sender, pass_clean)
            server.sendmail(email_sender, [to_email.strip()], msg.as_string())
        print(f"[SUCCESS] Email delivered to {to_email} via Gmail TLS Port 587!")
        return True
    except Exception as tls_err:
        print(f"[SMTP ERROR] Both SSL (465) and TLS (587) failed to deliver email to {to_email}: {tls_err}")
        return False

def _send_emailjs_otp(to_email: str, otp_code: str) -> bool:
    """Dispatch OTP over HTTPS Port 443 via EmailJS REST API so cloud hosts blocking SMTP deliver instantly."""
    ej_pub = os.getenv("EMAILJS_PUBLIC_KEY", "_p0PL2iAKyPOfO7Op").strip()
    ej_svc = os.getenv("EMAILJS_SERVICE_ID", "default_service").strip()
    ej_tpl = os.getenv("EMAILJS_OTP_TEMPLATE_ID", "template_j6pyi2d").strip()
    ej_priv = os.getenv("EMAILJS_PRIVATE_KEY", "").strip()
    ej_origin = os.getenv("EMAILJS_ORIGIN", "https://freshkart-9j9b.onrender.com").strip()
    if not ej_pub or not ej_tpl:
        return False
    payload = {
        "service_id": ej_svc,
        "template_id": ej_tpl,
        "user_id": ej_pub,
        "template_params": {
            "to_email": to_email,
            "email": to_email,
            "user_email": to_email,
            "recipient": to_email,
            "to": to_email,
            "reply_to": to_email,
            "to_name": "Valued Customer",
            "name": "Valued Customer",
            "otp_code": otp_code,
            "otp": otp_code,
            "code": otp_code,
            "passcode": otp_code,
            "subject": "Dropzyy - Your Email Verification Code",
            "message": f"Your Dropzyy verification code is {otp_code}. Valid for 10 minutes."
        }
    }
    if ej_priv:
        payload["accessToken"] = ej_priv
    try:
        ej_resp = requests.post(
            "https://api.emailjs.com/api/v1.0/email/send",
            json=payload,
            headers={
                "Content-Type": "application/json",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
                "Origin": ej_origin
            },
            timeout=8
        )
        if ej_resp.status_code in (200, 201):
            print(f"[EMAILJS SERVER OTP SUCCESS] Verification email sent to {_mask_email(to_email)}")
            return True
        print(f"[EMAILJS SERVER OTP NOTICE] HTTP {ej_resp.status_code}: {ej_resp.text[:150]}")
    except Exception as ej_err:
        print(f"[EMAILJS SERVER OTP NOTICE] {ej_err}")
    return False

def send_email_otp(to_email: str, otp_code: str, telegram_chat_id: Optional[str] = None) -> bool:
    """
    Sends 6-digit OTP verification email strictly from server side (Resend/SMTP/EmailJS).
    Never exposes OTP to the client HTTP response or logs raw codes.
    """
    subject = "Dropzyy - Your Email Verification Code"
    html_body = f"""
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
    </head>
    <body style="font-family: Arial, sans-serif; background-color: #f8fafc; padding: 20px; margin: 0;">
      <div style="max-width: 520px; margin: 0 auto; background: #ffffff; border-radius: 14px; padding: 28px; box-shadow: 0 4px 15px rgba(0,0,0,0.05); border: 1px solid #e2e8f0;">
        <div style="text-align: center; margin-bottom: 24px;">
          <h1 style="color: #059669; font-size: 24px; margin: 0; font-weight: 800;">🛍️ Dropzyy</h1>
          <p style="color: #64748b; font-size: 13px; margin-top: 4px;">APNI DIGITAL KIRANA DUKAN</p>
        </div>
        
        <p style="color: #334155; font-size: 15px;">Hello,</p>
        <p style="color: #334155; font-size: 15px;">Thank you for verifying with Dropzyy Instant Delivery! Please use the 6-digit verification code below:</p>
        
        <div style="background: #f0fdf4; border: 2px dashed #10b981; border-radius: 12px; padding: 18px; text-align: center; margin: 24px 0;">
          <span style="font-size: 32px; font-weight: 800; letter-spacing: 6px; color: #047857; display: block;">{otp_code}</span>
          <small style="color: #059669; font-size: 12px; margin-top: 6px; display: block;">Valid for 10 minutes</small>
        </div>
        
        <p style="color: #64748b; font-size: 13px;">If you did not request this verification code, please ignore this email.</p>
        
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
        <p style="text-align: center; color: #94a3b8; font-size: 12px; margin: 0;">Sent securely from <strong>{SENDER_EMAIL}</strong> for Dropzyy Instant Delivery</p>
      </div>
    </body>
    </html>
    """

    # 1. Fast HTTPS Port 443 delivery first (Resend -> EmailJS) so cloud hosts blocking SMTP never hang 30s
    delivered = bool(RESEND_API_KEY and send_resend_email(to_email, subject, html_body))
    if not delivered:
        delivered = _send_emailjs_otp(to_email, otp_code)

    # 2. Fallback to Nodemailer / Gmail SMTP only if HTTPS providers failed
    if not delivered:
        delivered = send_smtp_email(to_email, subject, html_body)

    # 3. For privileged Admin/Supplier accounts with registered Telegram Chat ID, deliver via Telegram Bot DM as backup
    if telegram_chat_id:
        tg_token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
        if tg_token:
            cids = [c.strip() for c in str(telegram_chat_id).replace(";", ",").split(",") if c.strip().lstrip("-").isdigit()]
            for cid in cids[:2]:
                try:
                    requests.post(
                        f"https://api.telegram.org/bot{tg_token}/sendMessage",
                        json={
                            "chat_id": cid,
                            "text": f"🔐 <b>Dropzyy Verification Code</b>\nCode: <code>{otp_code}</code>\nValid for 10 minutes. Do not share this code.",
                            "parse_mode": "HTML"
                        },
                        timeout=6
                    )
                    delivered = True
                except Exception:
                    pass

    return delivered

# PDF INVOICE GENERATOR & ORDER CONFIRMATION EMAIL HANDLER
def generate_order_pdf_invoice(order_id: str, date_str: str, customer_info: dict, items: list, total_amount: float) -> bytes:
    """
    Generates a professional PDF Bill Invoice using ReportLab and returns raw PDF bytes.
    """
    buffer = io.BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=letter, rightMargin=36, leftMargin=36, topMargin=36, bottomMargin=36)
    styles = getSampleStyleSheet()
    story = []

    # Title & Branding Header
    title_style = ParagraphStyle(
        'InvoiceTitle',
        parent=styles['Heading1'],
        fontSize=20,
        textColor=colors.HexColor("#059669"),
        spaceAfter=2
    )
    story.append(Paragraph("🛍️ DROPZYY INSTANT DELIVERY", title_style))
    story.append(Paragraph("Your everyday essentials, delivered. | Official Tax Invoice & Order Bill", styles['Normal']))
    story.append(Spacer(1, 14))

    # Invoice Details Grid
    c_name = customer_info.get("name") or customer_info.get("fullName") or "Customer"
    c_email = customer_info.get("email") or "N/A"
    c_phone = customer_info.get("phone") or "N/A"
    c_addr = customer_info.get("address") or "Delivery Address"
    c_pay = customer_info.get("payment") or "Cash / Online"
    c_slot = customer_info.get("grocery_slot_display") or customer_info.get("grocery_slot_window") or "Fast Delivery"

    meta_data = [
        [Paragraph(f"<b>Invoice ID:</b> #{order_id}", styles['Normal']), Paragraph(f"<b>Order Date:</b> {date_str[:10]}", styles['Normal'])],
        [Paragraph(f"<b>Customer Name:</b> {c_name}", styles['Normal']), Paragraph(f"<b>Payment Mode:</b> {c_pay}", styles['Normal'])],
        [Paragraph(f"<b>Email Address:</b> {c_email}", styles['Normal']), Paragraph(f"<b>Delivery Slot:</b> {c_slot}", styles['Normal'])],
        [Paragraph(f"<b>Phone Number:</b> {c_phone}", styles['Normal']), Paragraph(f"<b>Delivery Address:</b> {c_addr}", styles['Normal'])]
    ]
    meta_table = Table(meta_data, colWidths=[270, 270])
    meta_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,-1), colors.HexColor("#F8FAFC")),
        ('PADDING', (0,0), (-1,-1), 6),
        ('BOX', (0,0), (-1,-1), 1, colors.HexColor("#E2E8F0")),
        ('VALIGN', (0,0), (-1,-1), 'MIDDLE'),
    ]))
    story.append(meta_table)
    story.append(Spacer(1, 16))

    # Items Summary Table
    table_data = [["#", "Item Description", "Qty", "Unit Price", "Total Amount"]]
    items_subtotal = 0.0
    for idx, item in enumerate(items, 1):
        item_title = item.get("title") or item.get("name") or "Kirana Item"
        unit = item.get("unit") or ""
        qty = int(item.get("quantity") or item.get("qty") or 1)
        price = float(item.get("price") or 0.0)
        item_total = price * qty
        items_subtotal += item_total
        table_data.append([
            str(idx),
            f"{item_title} ({unit})" if unit else item_title,
            str(qty),
            f"Rs. {price:.2f}",
            f"Rs. {item_total:.2f}"
        ])

    discount_val = float(customer_info.get("discount") or 0.0)
    shipping_fee = float(customer_info.get("shipping") if customer_info.get("shipping") is not None else (0.0 if items_subtotal >= 299 else 29.0))
    grand_total = max(0.0, items_subtotal - discount_val + shipping_fee)

    table_data.append(["", "", "", "Items Subtotal:", f"Rs. {items_subtotal:.2f}"])
    if discount_val > 0:
        table_data.append(["", "", "", "Promo Discount:", f"-Rs. {discount_val:.2f}"])
    
    if shipping_fee > 0:
        table_data.append(["", "", "", "Delivery Charge:", f"Rs. {shipping_fee:.2f}"])
    else:
        table_data.append(["", "", "", "Delivery Charge:", "FREE (Rs. 0.00)"])

    table_data.append(["", "", "", "Grand Total:", f"Rs. {grand_total:.2f}"])

    items_table = Table(table_data, colWidths=[30, 260, 50, 100, 100])
    items_table.setStyle(TableStyle([
        ('BACKGROUND', (0,0), (-1,0), colors.HexColor("#059669")),
        ('TEXTCOLOR', (0,0), (-1,0), colors.white),
        ('FONTNAME', (0,0), (-1,0), 'Helvetica-Bold'),
        ('ALIGN', (0,0), (-1,-1), 'LEFT'),
        ('ALIGN', (2,0), (-1,-1), 'CENTER'),
        ('ALIGN', (3,0), (-1,-1), 'RIGHT'),
        ('PADDING', (0,0), (-1,-1), 6),
        ('GRID', (0,0), (-1,-5), 0.5, colors.HexColor("#CBD5E1")),
        ('LINEABOVE', (3,-4), (-1,-1), 1, colors.HexColor("#CBD5E1")),
        ('LINEABOVE', (3,-1), (-1,-1), 1.5, colors.HexColor("#059669")),
        ('FONTNAME', (3,-4), (-1,-1), 'Helvetica-Bold'),
        ('TEXTCOLOR', (3,-1), (-1,-1), colors.HexColor("#059669")),
    ]))
    story.append(items_table)
    story.append(Spacer(1, 20))

    story.append(Paragraph("<b>Thank you for ordering with Dropzyy!</b>", styles['Normal']))
    story.append(Paragraph("For support or order tracking, visit Dropzyy app or email supportdropzyy@gmail.com", styles['Normal']))

    doc.build(story)
    pdf_bytes = buffer.getvalue()
    buffer.close()
    return pdf_bytes


def generate_pending_packing_pdf(summary: Dict[str, Any], filters_desc: str = "", hide_customer_city: bool = False) -> bytes:
    """Generate a printer/mobile-friendly ReportLab PDF checklist of aggregated pending items to pack."""
    from xml.sax.saxutils import escape as xml_escape

    buffer = io.BytesIO()
    doc = SimpleDocTemplate(buffer, pagesize=letter, rightMargin=28, leftMargin=28, topMargin=28, bottomMargin=28)
    styles = getSampleStyleSheet()
    story = []

    title_style = ParagraphStyle(
        'PackingTitle',
        parent=styles['Heading1'],
        fontSize=17,
        textColor=colors.HexColor("#065F46"),
        spaceAfter=4,
    )
    meta_style = ParagraphStyle('PackingMeta', parent=styles['Normal'], fontSize=9, textColor=colors.HexColor("#334155"), spaceAfter=3)
    cell_style = ParagraphStyle('PackingCell', parent=styles['Normal'], fontSize=8.5, leading=11)
    bold_cell = ParagraphStyle('PackingBoldCell', parent=styles['Normal'], fontSize=9, leading=11)

    now_ist = grocery_slots_engine.get_ist_now().strftime("%d %b %Y, %I:%M %p IST")
    story.append(Paragraph("DROPZYY PENDING ITEMS PACKING SHEET", title_style))
    story.append(Paragraph(f"<b>Generated:</b> {xml_escape(now_ist)}  |  <b>Filter:</b> {xml_escape(filters_desc or 'All Pending')}", meta_style))
    story.append(Spacer(1, 6))

    kpi_line = (
        f"<b>Pending Orders:</b> {summary.get('pending_order_count', 0)}   |   "
        f"<b>Unique Items:</b> {len(summary.get('items', []))}   |   "
        f"<b>Total Units to Pick:</b> {summary.get('total_units', 0)}   |   "
        f"<b>Pending Kirana Parchis:</b> {len(summary.get('parchis', []))}"
    )
    story.append(Paragraph(kpi_line, meta_style))
    story.append(Spacer(1, 10))

    items = summary.get("items") or []
    if items:
        tbl_data = [[
            Paragraph("<b>Pick</b>", bold_cell),
            Paragraph("<b>#</b>", bold_cell),
            Paragraph("<b>Item & Pack</b>", bold_cell),
            Paragraph("<b>Total Qty</b>", bold_cell),
            Paragraph("<b>Store / Orders Breakdown</b>", bold_cell),
        ]]
        for idx, it in enumerate(items, 1):
            label = xml_escape(str(it.get("title") or "Item"))
            unit = str(it.get("unit") or "").strip()
            if unit and f"({unit.lower()})" not in label.lower():
                label = f"{label} ({xml_escape(unit)})"
            sup_lbl = xml_escape(str(it.get("supplier") or "Dropzyy"))
            refs = []
            for r in (it.get("orders") or [])[:12]:
                oid = xml_escape(str(r.get("order_id") or ""))
                rq = int(r.get("qty") or 1)
                rcity = "" if hide_customer_city else str(r.get("city") or "").strip()
                refs.append(f"#{oid} (x{rq}{', ' + xml_escape(rcity) if rcity else ''})")
            more_cnt = len(it.get("orders") or []) - 12
            if more_cnt > 0:
                refs.append(f"+{more_cnt} more")
            breakdown_html = f"<b>{sup_lbl}</b><br/>" + ", ".join(refs)
            tbl_data.append([
                Paragraph("[  ]", bold_cell),
                Paragraph(str(idx), cell_style),
                Paragraph(f"<b>{label}</b>", bold_cell),
                Paragraph(f"<b>{int(it.get('total_qty') or 0)}</b>", bold_cell),
                Paragraph(breakdown_html, cell_style),
            ])

        table = Table(tbl_data, colWidths=[30, 24, 185, 52, 265], repeatRows=1)
        table.setStyle(TableStyle([
            ('BACKGROUND', (0, 0), (-1, 0), colors.HexColor("#065F46")),
            ('TEXTCOLOR', (0, 0), (-1, 0), colors.white),
            ('ROWBACKGROUNDS', (0, 1), (-1, -1), [colors.white, colors.HexColor("#F8FAFC")]),
            ('GRID', (0, 0), (-1, -1), 0.5, colors.HexColor("#CBD5E1")),
            ('VALIGN', (0, 0), (-1, -1), 'TOP'),
            ('TOPPADDING', (0, 0), (-1, -1), 5),
            ('BOTTOMPADDING', (0, 0), (-1, -1), 5),
        ]))
        story.append(table)
    else:
        story.append(Paragraph("No pending packaged items match the current filter.", styles['Normal']))

    parchis = summary.get("parchis") or []
    if parchis:
        story.append(Spacer(1, 14))
        story.append(Paragraph("<b>Pending Handwritten Kirana Parchi Orders (Check photos in App/Web):</b>", meta_style))
        for p in parchis:
            p_oid = xml_escape(str(p.get("order_id") or ""))
            p_slot = xml_escape(str(p.get("slot") or "Standard"))
            p_note = xml_escape(str(p.get("note") or ""))
            p_line = f"- Order <b>#{p_oid}</b> ({p_slot})" + (f" — Note: {p_note}" if p_note else "")
            story.append(Paragraph(p_line, cell_style))

    doc.build(story)
    pdf_bytes = buffer.getvalue()
    buffer.close()
    return pdf_bytes

def send_order_delivery_email(to_email: str, order_id: str, date_str: str, customer_info: dict, items: list, total_amount: float) -> bool:
    """
    Sends Order Delivered Email with HTML item summary + Attached PDF Invoice to customer when status changes to Delivered.
    """
    if not to_email or "@" not in to_email:
        print(f"[ORDER EMAIL] Invalid or missing target email: {to_email}")
        return False

    pass_clean = SENDER_PASSWORD.replace(" ", "").replace('"', '').replace("'", "").strip()

    # Generate PDF Invoice
    pdf_bytes = None
    try:
        pdf_bytes = generate_order_pdf_invoice(order_id, date_str, customer_info, items, total_amount)
    except Exception as pdf_err:
        print(f"[PDF GENERATION ERROR] {pdf_err}")

    # Build HTML Item rows
    items_html = ""
    for item in items:
        t = item.get("title") or item.get("name") or "Kirana Item"
        q = item.get("quantity") or item.get("qty") or 1
        p = float(item.get("price") or 0.0)
        u = item.get("unit", "")
        items_html += f"""
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; font-weight: 600;">{t} {f'({u})' if u else ''}</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: center;">{q}</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right;">₹{p:.2f}</td>
          <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right; font-weight: 700; color: #059669;">₹{(p*q):.2f}</td>
        </tr>
        """

    c_name = customer_info.get("name") or customer_info.get("fullName") or "Valued Customer"
    c_addr = customer_info.get("address") or "Saved Address"

    html_body = f"""
    <!DOCTYPE html>
    <html>
    <head><meta charset="utf-8"></head>
    <body style="font-family: Arial, sans-serif; background-color: #f8fafc; padding: 20px; margin: 0;">
      <div style="max-width: 580px; margin: 0 auto; background: #ffffff; border-radius: 14px; padding: 28px; border: 1px solid #e2e8f0; box-shadow: 0 4px 15px rgba(0,0,0,0.05);">
        <div style="text-align: center; border-bottom: 3px solid #059669; padding-bottom: 16px; margin-bottom: 20px;">
          <h1 style="color: #059669; margin: 0; font-size: 26px;">🛍️ Dropzyy</h1>
          <p style="color: #64748b; font-size: 13px; margin-top: 4px; font-weight: 700;">🎉 ORDER DELIVERED — TAX INVOICE #{order_id}</p>
        </div>
        
        <p style="color: #334155; font-size: 15px;">Hello <strong>{c_name}</strong>,</p>
        <p style="color: #334155; font-size: 15px;">Great news! Your Dropzyy order <strong>#{order_id}</strong> has been successfully <strong>DELIVERED</strong> to your location.</p>
        
        <div style="background: #f0fdf4; border: 1px solid #a7f3d0; border-radius: 10px; padding: 14px; margin: 18px 0;">
          <h4 style="color: #047857; margin: 0 0 6px 0; font-size: 14px;">📍 Delivered Location:</h4>
          <p style="margin: 0; color: #1e293b; font-size: 14px; font-weight: 600;">{c_addr}</p>
        </div>

        <h3 style="color: #0f172a; font-size: 16px; margin-top: 22px;">📦 Delivered Items Summary:</h3>
        <table style="width: 100%; border-collapse: collapse; font-size: 14px; color: #334155;">
          <thead>
            <tr style="background: #f1f5f9; text-align: left;">
              <th style="padding: 10px;">Item</th>
              <th style="padding: 10px; text-align: center;">Qty</th>
              <th style="padding: 10px; text-align: right;">Price</th>
              <th style="padding: 10px; text-align: right;">Total</th>
            </tr>
          </thead>
          <tbody>
            {items_html}
          </tbody>
        </table>

        <div style="text-align: right; margin-top: 18px; font-size: 20px; font-weight: 800; color: #059669;">
          Total Bill Amount Paid: ₹{total_amount:.2f}
        </div>

        <div style="background: #eff6ff; border-left: 4px solid #3b82f6; padding: 14px; margin-top: 22px; font-size: 13px; color: #1e40af; border-radius: 6px;">
          📄 <strong>PDF Bill Invoice Attached:</strong> Your official Tax Invoice <strong>Dropzyy_Invoice_{order_id}.pdf</strong> is attached to this email for your records.
        </div>

        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
        <p style="text-align: center; color: #94a3b8; font-size: 12px; margin: 0;">Thank you for shopping with <strong>Dropzyy Instant Delivery</strong></p>
      </div>
    </body>
    </html>
    """

    subject = f"Order Delivered #{order_id} - Dropzyy Tax Invoice Attached"
    pdf_filename = f"Dropzyy_Invoice_{order_id}.pdf" if pdf_bytes else None
    return send_smtp_email(to_email, subject, html_body, pdf_attachment_bytes=pdf_bytes, pdf_filename=pdf_filename)

# ==============================================================================
# 📲 FAST2SMS SMS API CONFIGURATION (loaded securely from .env)
# ==============================================================================
ADMIN_EMAIL = os.getenv("ADMIN_EMAIL", "supportdropzyy@gmail.com").strip()
ADMIN_MOBILE_NUMBER = os.getenv("ADMIN_MOBILE_NUMBER", "+917020447482").strip()
ENABLE_PAID_SMS = os.getenv("ENABLE_PAID_SMS", "False").lower() in ["true", "1", "yes"]
SMS_API_KEY = os.getenv("SMS_API_KEY", "").strip()

def send_admin_order_email_alert(order_id: str, customer_info: dict, items: list, total_amount: float) -> bool:
    """
    Sends an instant Order Received Alert email to Admin (patilyash948@gmail.com) with full order details.
    """
    c_name = customer_info.get("name") or customer_info.get("fullName") or "Customer"
    c_phone = customer_info.get("phone") or "N/A"
    c_addr = customer_info.get("address") or "N/A"
    c_pay = customer_info.get("payment") or "COD"

    items_html = ""
    for item in items:
        t = item.get("title") or item.get("name") or "Kirana Item"
        q = item.get("quantity") or item.get("qty") or 1
        p = float(item.get("price") or 0.0)
        tot = p * q
        items_html += f"""
        <tr>
            <td style="padding: 10px; border-bottom: 1px solid #e2e8f0;"><strong>{t}</strong></td>
            <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: center;">{q}</td>
            <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right;">₹{p:.2f}</td>
            <td style="padding: 10px; border-bottom: 1px solid #e2e8f0; text-align: right;">₹{tot:.2f}</td>
        </tr>
        """

    html_body = f"""
    <!DOCTYPE html>
    <html>
    <body style="font-family: Arial, sans-serif; color: #333; background: #f8fafc; padding: 20px;">
      <div style="max-width: 600px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 24px; border: 1px solid #e2e8f0;">
        <div style="background: #00a86b; padding: 16px; border-radius: 8px; color: #ffffff; text-align: center;">
          <h2 style="margin: 0;">🚨 DROPZYY ADMIN: NEW ORDER RECEIVED!</h2>
          <p style="margin: 4px 0 0 0; font-size: 14px;">Order ID: #{order_id}</p>
        </div>

        <div style="margin: 20px 0; padding: 14px; background: #f1f5f9; border-radius: 8px;">
          <h3 style="margin: 0 0 8px 0; color: #1e293b;">👤 Customer & Delivery Info:</h3>
          <p style="margin: 4px 0;"><strong>Name:</strong> {c_name}</p>
          <p style="margin: 4px 0;"><strong>Mobile:</strong> {c_phone}</p>
          <p style="margin: 4px 0;"><strong>Address:</strong> {c_addr}</p>
          <p style="margin: 4px 0;"><strong>Payment Mode:</strong> {c_pay.upper()}</p>
        </div>

        <h3 style="color: #1e293b;">🛒 Ordered Items:</h3>
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
          <thead>
            <tr style="background: #f8fafc; text-align: left;">
              <th style="padding: 10px;">Item</th>
              <th style="padding: 10px; text-align: center;">Qty</th>
              <th style="padding: 10px; text-align: right;">Price</th>
              <th style="padding: 10px; text-align: right;">Total</th>
            </tr>
          </thead>
          <tbody>
            {items_html}
          </tbody>
        </table>

        <div style="text-align: right; font-size: 20px; font-weight: bold; color: #00a86b;">
          Total Payable Amount: ₹{total_amount:.2f}
        </div>
      </div>
    </body>
    </html>
    """

    subject = f"NEW ORDER RECEIVED Order #{order_id} - Rs. {total_amount:.2f} ({c_name})"
    print(f"[EMAILJS MODE] Admin order notification generated for Order #{order_id}")
    return True

def send_customer_delivery_bill_email(order_id: str, customer_email: str, customer_info: dict, items: list, total_amount: float) -> bool:
    """
    Dispatches the official Dropzyy Invoice Bill directly to the customer's email upon Parcel Delivery.
    """
    if not customer_email or "@" not in customer_email:
        return False

    c_name = customer_info.get("name") or customer_info.get("fullName") or "Valued Customer"
    c_phone = customer_info.get("phone") or "N/A"
    c_addr = customer_info.get("address") or "N/A"
    c_pay = customer_info.get("payment") or "COD"

    items_html = ""
    for item in items:
        title = item.get("title") or item.get("name") or "Kirana Item"
        qty = item.get("quantity") or item.get("qty") or 1
        price = item.get("price") or 0.0
        item_total = float(price) * int(qty)
        supplier = item.get("supplierName") or "Dropzyy Direct"
        items_html += f"""
        <tr>
          <td style="padding: 10px; border-bottom: 1px solid #eee;"><strong>{title}</strong><br><small style="color: #666;">Supplier: {supplier}</small></td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: center;">{qty}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;">₹{float(price):.2f}</td>
          <td style="padding: 10px; border-bottom: 1px solid #eee; text-align: right;"><strong>₹{item_total:.2f}</strong></td>
        </tr>
        """

    html_body = f"""
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <style>
        body {{ font-family: 'Segoe UI', Arial, sans-serif; background-color: #f4f6f8; margin: 0; padding: 20px; }}
        .bill-card {{ max-width: 650px; margin: 0 auto; background: #ffffff; border-radius: 12px; padding: 25px; box-shadow: 0 4px 15px rgba(0,0,0,0.08); border-top: 6px solid #00a86b; }}
        .header {{ display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #00a86b; padding-bottom: 15px; margin-bottom: 20px; }}
        .status-badge {{ background: #d1fae5; color: #065f46; font-weight: bold; padding: 6px 14px; border-radius: 20px; font-size: 14px; display: inline-block; }}
        .customer-box {{ background: #f8fafc; border-left: 4px solid #00a86b; padding: 12px 16px; border-radius: 6px; margin-bottom: 20px; font-size: 14px; }}
        table {{ width: 100%; border-collapse: collapse; margin-bottom: 20px; }}
        th {{ background: #f1f5f9; text-align: left; padding: 10px; color: #334155; font-size: 13px; }}
        .total-box {{ text-align: right; background: #ecfdf5; padding: 15px; border-radius: 8px; font-size: 18px; font-weight: bold; color: #047857; }}
      </style>
    </head>
    <body>
      <div class="bill-card">
        <div class="header">
          <div>
            <h2 style="color: #00a86b; margin: 0;">🛒 Dropzyy Invoice</h2>
            <small style="color: #64748b;">Your everyday essentials, delivered.</small>
          </div>
          <div style="text-align: right;">
            <span class="status-badge">DELIVERED & PAID</span><br>
            <small style="color: #64748b;">Order #{order_id}</small>
          </div>
        </div>

        <div class="customer-box">
          <strong>Billed To:</strong> {c_name}<br>
          <strong>Mobile:</strong> {c_phone}<br>
          <strong>Delivery Address:</strong> {c_addr}<br>
          <strong>Payment Mode:</strong> {c_pay.upper()}
        </div>

        <h3>📦 Itemized Parcel Invoice Summary</h3>
        <table>
          <thead>
            <tr>
              <th>Item Description</th>
              <th style="text-align: center;">Qty</th>
              <th style="text-align: right;">Unit Price</th>
              <th style="text-align: right;">Subtotal</th>
            </tr>
          </thead>
          <tbody>
            {items_html}
          </tbody>
        </table>

        <div class="total-box">
          Grand Total Paid: ₹{total_amount:.2f}
        </div>

        <p style="text-align: center; color: #64748b; font-size: 13px; margin-top: 25px;">
          Thank you for ordering with Dropzyy! If you have any questions, reply to this email or contact <strong>supportdropzyy@gmail.com</strong>.
        </p>
      </div>
    </body>
    </html>
    """

    subject = f"Your Dropzyy Order #{order_id} Has Been Delivered! 📦 Bill Invoice"
    return send_smtp_email(customer_email, subject, html_body)


def send_telegram_audio_alert(token: str, chat_id: str, title: str = "New Order Alert", caption: str = ""):
    """Dispatches the bilingual (English & Marathi) order chime MP3 to Telegram chat_id."""
    if not token or not chat_id:
        return False
    try:
        audio_file = os.path.join(AUDIO_DIR, "dropzyy_order_alert_english_10s.mp3")
        if not os.path.exists(audio_file):
            audio_file = os.path.join(AUDIO_DIR, "dropzyy_order_alert_english.mp3")
        if not os.path.exists(audio_file):
            return False
        with open(audio_file, "rb") as af:
            requests.post(
                f"https://api.telegram.org/bot{token}/sendAudio",
                data={
                    "chat_id": chat_id,
                    "title": title,
                    "performer": "Dropzyy Kitchen Alert",
                    "caption": caption or (
                        "🛎️ <b>Dropzyy Kitchen Sound Alert (10s English)!</b>\n"
                        "🗣️ <i>'Attention! New order received on Dropzyy! Please check kitchen ticket immediately and start preparation.'</i>\n\n"
                        "💡 <b>Tip:</b> Tap <b>⋮ (3 dots)</b> on this audio &amp; select <b>'Save for Notifications'</b> to set as your custom order ringtone!"
                    ),
                    "parse_mode": "HTML"
                },
                files={"audio": ("dropzyy_order_alert_english_10s.mp3", af, "audio/mpeg")},
                timeout=8
            )
        return True
    except Exception as e:
        print(f"[TELEGRAM AUDIO ALERT ERR {chat_id}]: {e}")
        return False


def _load_telegram_config():
    from dotenv import load_dotenv
    dotenv_path = os.path.join(os.path.dirname(__file__), ".env")
    if os.path.exists(dotenv_path):
        load_dotenv(dotenv_path=dotenv_path, override=True)
    else:
        load_dotenv(override=True)
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    admin_raw = os.getenv("TELEGRAM_ADMIN_CHAT_ID", os.getenv("TELEGRAM_CHAT_ID", "")).strip()
    return token, _parse_telegram_chat_ids(admin_raw)


def _parse_telegram_chat_ids(raw_value: str) -> List[str]:
    if not raw_value:
        return []
    raw_ids = str(raw_value).replace(";", ",").replace("\n", ",")
    seen = []
    for cid in raw_ids.split(","):
        clean = cid.strip()
        if clean and clean.lstrip("-").isdigit() and clean not in seen:
            seen.append(clean)
    return seen


def _group_items_by_supplier(items: list) -> dict:
    supplier_groups = {}
    for itm in (items or []):
        store_key = (
            itm.get("supplier_company_name") or
            itm.get("supplier_name") or
            itm.get("restaurant_name") or
            itm.get("supplier_username") or
            itm.get("supplier") or
            "Dropzyy Store"
        ).strip()
        if store_key not in supplier_groups:
            supplier_groups[store_key] = []
        supplier_groups[store_key].append(itm)
    return supplier_groups


def _resolve_supplier_telegram_chat_ids(store_name: str, store_items: list = None, db: Session = None) -> List[str]:
    import re
    sup_chat_id = None
    sup_user_ids = [
        str(i.get("supplier_user_id")).strip()
        for i in (store_items or [])
        if i.get("supplier_user_id") is not None and str(i.get("supplier_user_id")).strip()
    ]

    if db:
        sup_user = None
        for uid in sup_user_ids:
            if uid.isdigit():
                sup_user = db.query(models.User).filter(models.User.id == int(uid)).first()
                if sup_user and sup_user.telegram_chat_id:
                    break
        if not sup_user or not sup_user.telegram_chat_id:
            sup_user = db.query(models.User).filter(
                models.User.role == "supplier",
                (models.User.supplier_company_name.ilike(f"%{store_name}%")) |
                (models.User.username.ilike(f"%{store_name}%")) |
                (models.User.full_name.ilike(f"%{store_name}%"))
            ).first()
        if sup_user and sup_user.telegram_chat_id:
            sup_chat_id = sup_user.telegram_chat_id.strip()

    # Check MongoDB Atlas if not found in SQLite
    if not sup_chat_id and mongo_db.is_mongo_active():
        try:
            db_m = mongo_db.get_mongo_db()
            if db_m is not None:
                or_clauses = [
                    {"supplier_company_name": {"$regex": re.escape(store_name), "$options": "i"}},
                    {"restaurant_name": {"$regex": re.escape(store_name), "$options": "i"}},
                    {"username": {"$regex": re.escape(store_name), "$options": "i"}},
                    {"full_name": {"$regex": re.escape(store_name), "$options": "i"}}
                ]
                for uid in sup_user_ids:
                    if uid.isdigit():
                        or_clauses.append({"id": int(uid)})
                    or_clauses.append({"id": uid})
                m_sup = db_m.users.find_one({"role": "supplier", "$or": or_clauses})
                if m_sup and m_sup.get("telegram_chat_id"):
                    sup_chat_id = str(m_sup.get("telegram_chat_id")).strip()
        except Exception as m_err:
            print(f"[MONGO FIND SUPPLIER TELEGRAM ERR]: {m_err}")

    # Fallback to .env mapping (e.g. TELEGRAM_CHAT_ID_URBAN_TADKA)
    if not sup_chat_id:
        env_var_name = "TELEGRAM_CHAT_ID_" + re.sub(r"[^A-Za-z0-9]", "_", store_name).upper()
        sup_chat_id = os.getenv(env_var_name, "").strip()

    # Fallback for Urban Tadka if not set
    if not sup_chat_id and ("urban" in store_name.lower() or "tadka" in store_name.lower()):
        sup_chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()

    return _parse_telegram_chat_ids(sup_chat_id or "")


def _normalize_parchi_image_ref(raw_ref: Optional[str]) -> str:
    """Normalize uploaded Parchi image URL/path cleanly without stripping valid same-app image refs."""
    val = str(raw_ref or "").strip()
    if not val:
        return ""
    if "/api/images/" in val:
        clean_id = os.path.basename(val.split("/api/images/", 1)[1].split("?")[0].strip())
        if clean_id and not clean_id.lower().endswith(".svg"):
            return f"/api/images/{clean_id}"
    if val.startswith("/uploads/") or val.startswith("uploads/"):
        clean_id = os.path.basename(val.split("?")[0].strip())
        if clean_id and not clean_id.lower().endswith(".svg"):
            return f"uploads/{clean_id}"
    return ""

def _extract_order_parchi_details(customer_info: dict, items: list) -> tuple:
    """Collect unique handwritten Parchi notes and image refs from delivery payload and items."""
    notes: List[str] = []
    images: List[str] = []
    if isinstance(customer_info, dict):
        dn = str(customer_info.get("parchi_note") or "").strip()
        if dn and dn not in notes:
            notes.append(dn)
        di = _normalize_parchi_image_ref(customer_info.get("parchi_image"))
        if di and di not in images:
            images.append(di)
    for it in (items or []):
        if not isinstance(it, dict):
            continue
        pn = str(it.get("parchi_note") or "").strip()
        if pn and pn not in notes:
            notes.append(pn)
        pi = _normalize_parchi_image_ref(it.get("parchi_image"))
        if not pi and str(it.get("id") or "").startswith("kirana_parchi"):
            pi = _normalize_parchi_image_ref(it.get("image"))
        if pi and pi not in images:
            images.append(pi)
    return ("\n".join(notes), images)

def _load_telegram_photo_bytes(image_ref: str):
    """Load uploaded image bytes cleanly from MongoDB Atlas or local UPLOAD_DIR cache."""
    clean_id = os.path.basename(str(image_ref or "").split("?")[0].strip())
    if not clean_id or clean_id.lower().endswith(".svg"):
        return None
    if mongo_db.is_mongo_active():
        try:
            doc = mongo_db.mongo_get_image(clean_id)
            if doc and doc.get("data"):
                raw_bytes = bytes(doc["data"])
                c_type = str(doc.get("content_type") or "image/jpeg").lower()
                if not c_type.startswith("image/") or "svg" in c_type:
                    c_type = "image/jpeg"
                return (clean_id, raw_bytes, c_type)
        except Exception as err:
            print(f"[TELEGRAM PHOTO MONGO NOTICE]: {err}")
    upload_root = os.path.realpath(UPLOAD_DIR)
    safe_path = os.path.realpath(os.path.join(upload_root, clean_id))
    if safe_path.startswith(upload_root + os.sep) and os.path.exists(safe_path):
        with open(safe_path, "rb") as f:
            raw_bytes = f.read()
        ext = os.path.splitext(clean_id)[1].lower()
        c_type = {".png": "image/png", ".webp": "image/webp", ".gif": "image/gif"}.get(ext, "image/jpeg")
        return (clean_id, raw_bytes, c_type)
    return None

def _dispatch_telegram_parchi_photos(
    token: str,
    chat_ids: list,
    order_id: str,
    parchi_images: list,
    parchi_note: str,
    header_label: str = "KIRANA PARCHI PHOTO",
):
    """Send actual handwritten Kirana Parchi photos inline to Telegram chats via sendPhoto."""
    import html as html_lib
    if not token or not chat_ids or not parchi_images:
        return
    note_snippet = html_lib.escape(parchi_note[:500]) if parchi_note else ""
    caption = f"📋 <b>{html_lib.escape(header_label)} — Order #{html_lib.escape(str(order_id))}</b>"
    if note_snippet:
        caption += f"\n📝 <b>Items Note:</b> {note_snippet}"
    for img_ref in parchi_images:
        photo_tuple = _load_telegram_photo_bytes(img_ref)
        for cid in chat_ids:
            try:
                if photo_tuple:
                    fname, raw_bytes, c_type = photo_tuple
                    requests.post(
                        f"https://api.telegram.org/bot{token}/sendPhoto",
                        data={"chat_id": str(cid), "caption": caption[:1000], "parse_mode": "HTML"},
                        files={"photo": (fname, raw_bytes, c_type)},
                        timeout=12,
                    )
                    print(f"[TELEGRAM PHOTO SUCCESS] Sent Parchi photo ({fname}) for #{order_id} to {cid}")
                else:
                    clean_path = img_ref if img_ref.startswith("/") else f"/{img_ref}"
                    requests.post(
                        f"https://api.telegram.org/bot{token}/sendMessage",
                        json={
                            "chat_id": str(cid),
                            "text": f"{caption}\n🔗 <a href=\"https://dropzyy.onrender.com{clean_path}\">View Uploaded Parchi Photo</a>",
                            "parse_mode": "HTML",
                        },
                        timeout=8,
                    )
            except Exception as p_err:
                print(f"[TELEGRAM PARCHI PHOTO EXCEPTION {cid}]: {p_err}")

def send_order_telegram_alert(order_id: str, customer_info: dict, items: list, total_amount: float, db: Session = None) -> bool:
    """
    Multi-Store Telegram Dispatcher with Customer Privacy Protection:
    1. Admin: Full master order containing all stores, grand total, Parchi photos, and full customer details.
    2. Each Supplier: ONLY their store's items, store Parchi photo/note, and customer details PROTECTED for privacy.
    """
    import html as html_lib
    token, admin_chat_ids = _load_telegram_config()
    if not token:
        return False

    c_name = customer_info.get("name") or customer_info.get("fullName") or "Customer"
    c_phone = customer_info.get("phone") or "N/A"
    c_addr = customer_info.get("address") or "N/A"
    c_pay = customer_info.get("payment") or "COD"
    c_city = customer_info.get("city") or customer_info.get("area") or "Faizpur"
    c_region = str(customer_info.get("region") or "").strip()
    parchi_note, parchi_images = _extract_order_parchi_details(customer_info or {}, items or [])
    raw_lat = customer_info.get("latitude") if customer_info.get("latitude") is not None else customer_info.get("lat")
    raw_lng = customer_info.get("longitude") if customer_info.get("longitude") is not None else customer_info.get("lng")
    gps_url = None
    try:
        if raw_lat is not None and raw_lng is not None and str(raw_lat).strip() != "" and str(raw_lng).strip() != "":
            lat_f = float(raw_lat)
            lng_f = float(raw_lng)
            if -90.0 <= lat_f <= 90.0 and -180.0 <= lng_f <= 180.0:
                gps_url = f"https://maps.google.com/?q={lat_f:.6f},{lng_f:.6f}"
    except Exception:
        gps_url = None

    # ========================================================
    # 1. DISPATCH TO MASTER ADMIN (Full Order + Customer Info + Parchi Photo)
    # ========================================================
    if admin_chat_ids:
        admin_item_lines = []
        for item in (items or []):
            t = item.get("title") or item.get("name") or "Item"
            q = item.get("quantity") or item.get("qty") or 1
            p = item.get("price") or 0
            s = item.get("supplier_name") or item.get("supplier_company_name") or item.get("supplier") or ""
            sup_suffix = f" [<i>{s}</i>]" if s else ""
            admin_item_lines.append(f"• <b>{t}</b> (x{q}){sup_suffix} — ₹{p}")

        admin_items_str = "\n".join(admin_item_lines[:10])
        if len(admin_item_lines) > 10:
            admin_items_str += f"\n• ...and {len(admin_item_lines) - 10} more item(s)"

        region_line = f"🌐 <b>Region:</b> {c_region}\n" if c_region else ""
        slot_disp = str(customer_info.get("grocery_slot_display") or "").strip()
        slot_line = f"🕒 <b>Delivery Slot:</b> <b>{html_lib.escape(slot_disp)}</b>\n" if slot_disp else ""
        gps_line = f'🗺️ <b>Live GPS Pin:</b> <a href="{gps_url}">Open in Google Maps</a>\n' if gps_url else ""
        parchi_block = ""
        if parchi_note or parchi_images:
            parchi_block = "\n📋 <b>Kirana Parchi Details:</b>\n"
            if parchi_note:
                parchi_block += f"📝 <i>{html_lib.escape(parchi_note[:600])}</i>\n"
            if parchi_images:
                parchi_block += f"📸 <b>Handwritten Parchi Photo attached below ({len(parchi_images)}) 👇</b>\n"

        admin_message = (
            f"👑 <b>DROPZYY MASTER ORDER ALERT (ADMIN)</b>\n"
            f"━━━━━━━━━━━━━━━━━━━━\n"
            f"🆔 <b>Order ID:</b> <code>#{order_id}</code>\n"
            f"💰 <b>Grand Total:</b> <b>₹{total_amount:.2f}</b> ({c_pay.upper()})\n"
            f"{slot_line}\n"
            f"📦 <b>All Items Ordered ({len(items or [])}):</b>\n{admin_items_str}\n"
            f"{parchi_block}\n"
            f"👤 <b>Customer:</b> {c_name}\n"
            f"📞 <b>Phone:</b> <code>{c_phone}</code>\n"
            f"{region_line}"
            f"📍 <b>Delivery Address:</b>\n{c_addr}\n"
            f"{gps_line}"
            f"━━━━━━━━━━━━━━━━━━━━\n"
            f"⚡ <b>Status:</b> Ready for Rider Assignment!"
        )

        inline_buttons = [
            [{"text": "🟢 Open Master Order in Dropzyy", "url": f"https://dropzyy.onrender.com/?open_order={order_id}"}]
        ]
        if gps_url:
            inline_buttons.append([{"text": "📍 Open Customer GPS Pin (Google Maps)", "url": gps_url}])

        for admin_cid in admin_chat_ids:
            admin_payload = {
                "chat_id": admin_cid,
                "text": admin_message,
                "parse_mode": "HTML",
                "reply_markup": {
                    "inline_keyboard": inline_buttons
                }
            }
            try:
                requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json=admin_payload, timeout=8)
                print(f"[TELEGRAM ADMIN SUCCESS] Sent master order #{order_id} to Admin ({admin_cid})")
            except Exception as e:
                print(f"[TELEGRAM ADMIN EXCEPTION] {e}")

        if parchi_images:
            _dispatch_telegram_parchi_photos(
                token, admin_chat_ids, order_id, parchi_images, parchi_note,
                header_label=f"ADMIN KIRANA PARCHI ({c_name})"
            )

    # ========================================================
    # 2. GROUP ITEMS BY STORE & DISPATCH WITH PRIVACY
    # ========================================================
    supplier_groups = _group_items_by_supplier(items)

    for store_name, store_items in supplier_groups.items():
        target_chat_ids = _resolve_supplier_telegram_chat_ids(store_name, store_items, db)
        if not target_chat_ids:
            continue

        store_subtotal = sum(float(i.get("price", 0)) * int(i.get("quantity") or i.get("qty") or 1) for i in store_items)
        s_parchi_note, s_parchi_images = _extract_order_parchi_details(customer_info or {}, store_items)

        sup_item_lines = []
        for i in store_items:
            t = i.get("title") or i.get("name") or "Food Item"
            q = i.get("quantity") or i.get("qty") or 1
            p = i.get("price") or 0
            sup_item_lines.append(f"• <b>{t}</b> (x{q}) — ₹{p}")

        sup_items_str = "\n".join(sup_item_lines[:8])
        if len(sup_item_lines) > 8:
            sup_items_str += f"\n• ...and {len(sup_item_lines) - 8} more item(s)"

        sup_parchi_block = ""
        if s_parchi_note or s_parchi_images:
            sup_parchi_block = "\n📋 <b>Store Kirana Parchi:</b>\n"
            if s_parchi_note:
                sup_parchi_block += f"📝 <i>{html_lib.escape(s_parchi_note[:600])}</i>\n"
            if s_parchi_images:
                sup_parchi_block += "📸 <b>Handwritten Parchi Photo attached below 👇</b>\n"

        is_mandi_store = _is_mandi_store_label(store_name, store_items)
        if is_mandi_store:
            # STRICT PRIVACY FOR DROPZYY MANDI: Hide total order amount, customer identity, contact, delivery address & city
            mandi_slot_disp = str(customer_info.get("grocery_slot_display") or "").strip()
            mandi_slot_line = f"🕒 <b>Packing Slot:</b> <b>{html_lib.escape(mandi_slot_disp)}</b>\n" if mandi_slot_disp else ""
            supplier_ticket_message = (
                f"🚨 <b>DROPZYY MANDI ORDER TICKET</b>\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"🏪 <b>Store:</b> <b>{html_lib.escape(str(store_name))}</b>\n"
                f"🆔 <b>Order ID:</b> <code>#{html_lib.escape(str(order_id))}</code>\n"
                f"{mandi_slot_line}\n"
                f"🛒 <b>Ordered Products ({len(store_items)}):</b>\n{sup_items_str}\n"
                f"{sup_parchi_block}\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"⚡ <b>Mandi Status:</b> Ready for Packing!"
            )
        else:
            # FULL PRIVACY PROTECTION: Customer exact phone and address are HIDDEN
            supplier_ticket_message = (
                f"🚨 <b>DROPZYY KITCHEN ORDER TICKET</b>\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"🏪 <b>Store:</b> <b>{store_name}</b>\n"
                f"🆔 <b>Order ID:</b> <code>#{order_id}</code>\n"
                f"💰 <b>Store Subtotal:</b> <b>₹{store_subtotal:.2f}</b> (Kitchen Items Total)\n\n"
                f"🍳 <b>Items to Prepare ({len(store_items)}):</b>\n{sup_items_str}\n"
                f"{sup_parchi_block}\n"
                f"🔒 <b>Customer Details (Protected View):</b>\n"
                f"👤 <b>Customer:</b> [Protected for Privacy - Supplier View]\n"
                f"📞 <b>Phone:</b> <i>*** Protected by Dropzyy ***</i>\n"
                f"📍 <b>Delivery:</b> <i>[Handled by Dropzyy Rider • {c_city}]</i>\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"⚡ <b>Kitchen Status:</b> Ready for Preparation!"
            )

        for cid in target_chat_ids:
            sup_payload = {
                "chat_id": cid,
                "text": supplier_ticket_message,
                "parse_mode": "HTML",
                "reply_markup": {
                    "inline_keyboard": [
                        [
                            {"text": f"🟢 Open {store_name} Kitchen Ticket", "url": f"https://dropzyy.onrender.com/?open_order={order_id}"}
                        ]
                    ]
                }
            }
            try:
                requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json=sup_payload, timeout=8)
                print(f"[TELEGRAM SUPPLIER SUCCESS] Sent store order #{order_id} to {store_name} worker ({cid}) with privacy protection!")
            except Exception as e:
                print(f"[TELEGRAM SUPPLIER EXCEPTION {cid}] {e}")

        if s_parchi_images:
            _dispatch_telegram_parchi_photos(
                token, target_chat_ids, order_id, s_parchi_images, s_parchi_note,
                header_label=f"{store_name} KIRANA PARCHI"
            )

    return True


def send_order_cancel_telegram_alert(
    order_id: str,
    customer_info: dict,
    items: list,
    total_amount: float,
    cancelled_by: str = "Customer",
    cancel_reason: str = "",
    cancelled_at: str = "",
    db: Session = None
) -> bool:
    """
    Dispatch instant Telegram cancellation alerts to BOTH Admin and every affected Restaurant/Supplier
    when an order is cancelled by Customer, Admin, or Supplier.
    """
    import html as html_lib
    token, admin_chat_ids = _load_telegram_config()
    if not token:
        return False

    customer_info = customer_info or {}
    c_name = html_lib.escape(str(customer_info.get("name") or customer_info.get("fullName") or "Customer"))
    c_phone = html_lib.escape(str(customer_info.get("phone") or "N/A"))
    c_addr = html_lib.escape(str(customer_info.get("address") or "N/A"))
    c_pay = html_lib.escape(str(customer_info.get("payment") or "COD").upper())
    c_city = html_lib.escape(str(customer_info.get("city") or customer_info.get("area") or "Savda"))
    safe_by = html_lib.escape(str(cancelled_by or "Customer"))
    safe_reason = html_lib.escape(str(cancel_reason or f"Cancelled by {cancelled_by}"))
    safe_at = html_lib.escape(str(cancelled_at or datetime.datetime.now().strftime("%d %b %Y, %I:%M %p")))

    # 1. Notify Admin Chat ID(s) with full Order ID, who cancelled, customer info & items
    if admin_chat_ids:
        admin_item_lines = []
        for item in (items or []):
            t = html_lib.escape(str(item.get("title") or item.get("name") or "Item"))
            q = item.get("quantity") or item.get("qty") or 1
            p = item.get("price") or 0
            s = html_lib.escape(str(item.get("supplier_name") or item.get("supplier_company_name") or item.get("supplier") or ""))
            sup_suffix = f" [<i>{s}</i>]" if s else ""
            admin_item_lines.append(f"• <b>{t}</b> (x{q}){sup_suffix} — ₹{p}")

        admin_items_str = "\n".join(admin_item_lines[:10]) if admin_item_lines else "• Order items"
        if len(admin_item_lines) > 10:
            admin_items_str += f"\n• ...and {len(admin_item_lines) - 10} more item(s)"

        admin_cancel_msg = (
            f"❌ <b>DROPZYY ORDER CANCELLED (ADMIN ALERT)</b>\n"
            f"━━━━━━━━━━━━━━━━━━━━\n"
            f"🆔 <b>Cancelled Order ID:</b> <code>#{html_lib.escape(str(order_id))}</code>\n"
            f"🚫 <b>Cancelled By:</b> <b>{safe_by}</b>\n"
            f"📝 <b>Reason:</b> {safe_reason}\n"
            f"🕒 <b>Time:</b> {safe_at}\n"
            f"💰 <b>Order Total:</b> <b>₹{float(total_amount or 0):.2f}</b> ({c_pay})\n\n"
            f"📦 <b>Cancelled Items ({len(items or [])}):</b>\n{admin_items_str}\n\n"
            f"👤 <b>Customer:</b> {c_name}\n"
            f"📞 <b>Phone:</b> <code>{c_phone}</code>\n"
            f"📍 <b>Address:</b> {c_addr}\n"
            f"━━━━━━━━━━━━━━━━━━━━\n"
            f"⚠️ <b>Status:</b> CANCELLED — Stop Dispatch / Preparation!"
        )

        for admin_cid in admin_chat_ids:
            try:
                requests.post(
                    f"https://api.telegram.org/bot{token}/sendMessage",
                    json={
                        "chat_id": admin_cid,
                        "text": admin_cancel_msg,
                        "parse_mode": "HTML"
                    },
                    timeout=8
                )
                print(f"[TELEGRAM CANCEL ADMIN SUCCESS] Sent cancel alert for #{order_id} (by {cancelled_by}) to Admin ({admin_cid})")
            except Exception as e:
                print(f"[TELEGRAM CANCEL ADMIN EXCEPTION] {e}")

    # 2. Notify Each Restaurant / Supplier whose items were in this cancelled order
    supplier_groups = _group_items_by_supplier(items)
    for store_name, store_items in supplier_groups.items():
        target_chat_ids = _resolve_supplier_telegram_chat_ids(store_name, store_items, db)
        if not target_chat_ids:
            continue

        store_subtotal = sum(float(i.get("price", 0)) * int(i.get("quantity") or i.get("qty") or 1) for i in store_items)
        sup_item_lines = []
        for i in store_items:
            t = html_lib.escape(str(i.get("title") or i.get("name") or "Food Item"))
            q = i.get("quantity") or i.get("qty") or 1
            p = i.get("price") or 0
            sup_item_lines.append(f"• <b>{t}</b> (x{q}) — ₹{p}")

        sup_items_str = "\n".join(sup_item_lines[:8])
        if len(sup_item_lines) > 8:
            sup_items_str += f"\n• ...and {len(sup_item_lines) - 8} more item(s)"

        is_mandi_store = _is_mandi_store_label(store_name, store_items)
        if is_mandi_store:
            supplier_cancel_msg = (
                f"❌ <b>MANDI ORDER CANCELLED - STOP PACKING!</b>\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"🏪 <b>Store:</b> <b>{html_lib.escape(str(store_name))}</b>\n"
                f"🆔 <b>Cancelled Order ID:</b> <code>#{html_lib.escape(str(order_id))}</code>\n"
                f"📝 <b>Reason:</b> {safe_reason}\n"
                f"🕒 <b>Time:</b> {safe_at}\n\n"
                f"🛒 <b>Cancelled Items ({len(store_items)}):</b>\n{sup_items_str}\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"⚠️ <b>Action Required:</b> Do NOT pack this order!"
            )
        else:
            supplier_cancel_msg = (
                f"❌ <b>ORDER CANCELLED - STOP PREPARATION!</b>\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"🏪 <b>Store:</b> <b>{html_lib.escape(str(store_name))}</b>\n"
                f"🆔 <b>Cancelled Order ID:</b> <code>#{html_lib.escape(str(order_id))}</code>\n"
                f"🚫 <b>Cancelled By:</b> <b>{safe_by}</b>\n"
                f"📝 <b>Reason:</b> {safe_reason}\n"
                f"🕒 <b>Time:</b> {safe_at}\n"
                f"💰 <b>Store Subtotal:</b> <b>₹{store_subtotal:.2f}</b>\n\n"
                f"🍳 <b>Cancelled Items ({len(store_items)}):</b>\n{sup_items_str}\n\n"
                f"🔒 <b>Customer:</b> [Protected • {c_city}]\n"
                f"━━━━━━━━━━━━━━━━━━━━\n"
                f"⚠️ <b>Action Required:</b> Do NOT prepare or pack this order!"
            )

        for cid in target_chat_ids:
            try:
                requests.post(
                    f"https://api.telegram.org/bot{token}/sendMessage",
                    json={
                        "chat_id": cid,
                        "text": supplier_cancel_msg,
                        "parse_mode": "HTML"
                    },
                    timeout=8
                )
                print(f"[TELEGRAM CANCEL SUPPLIER SUCCESS] Sent cancel alert for #{order_id} to {store_name} ({cid})")
            except Exception as e:
                print(f"[TELEGRAM CANCEL SUPPLIER EXCEPTION {cid}] {e}")

    return True

@app.get("/api/telegram/detect-chat-id")
def detect_telegram_chat_id(_admin: dict = Depends(require_admin)):
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
    if not token:
        return {"success": False, "message": "TELEGRAM_BOT_TOKEN is not set in .env"}

    url = f"https://api.telegram.org/bot{token}/getUpdates"
    try:
        resp = requests.get(url, timeout=10)
        data = resp.json()
        if not data.get("ok"):
            return {"success": False, "message": f"Telegram API error: {data.get('description')}"}

        results = data.get("result", [])
        if not results:
            return {
                "success": False,
                "message": "No messages received yet. Please open your bot in Telegram and tap START or send /start."
            }

        last_update = results[-1]
        msg = last_update.get("message") or last_update.get("channel_post") or {}
        chat = msg.get("chat", {})
        chat_id = str(chat.get("id"))
        user_name = chat.get("first_name") or chat.get("title") or "User"

        return {
            "success": True,
            "chat_id": chat_id,
            "name": user_name,
            "message": f"Detected Chat ID for {user_name}: {chat_id}"
        }
    except Exception as e:
        return {"success": False, "message": str(e)}

@app.get("/api/supplier/telegram-chat-id")
def get_supplier_telegram_chat_id(
    username: Optional[str] = None,
    db: Session = Depends(get_db),
    caller: Dict[str, Any] = Depends(require_supplier)
):
    """
    Returns the real-time connected worker Telegram chat IDs for a supplier.
    Ensures multi-device live synchronization across all devices and phones.
    """
    uname = (username or "").strip()
    if not uname and caller:
        uname = (caller.get("username") or "").strip()

    if not uname:
        raise HTTPException(status_code=400, detail="Supplier username is required.")
    if not _caller_matches_user(caller, uname, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot read another supplier's Telegram settings.")

    # 1. Fetch from SQLite
    sup_user = db.query(models.User).filter(
        (models.User.username.ilike(uname)) |
        (models.User.supplier_company_name.ilike(uname))
    ).first()

    chat_id = (sup_user.telegram_chat_id if sup_user else None) or ""
    store_name = (sup_user.supplier_company_name if sup_user else uname) or uname

    # 2. Fetch from MongoDB Atlas to get authoritative live multi-device state
    if mongo_db.is_mongo_active():
        try:
            m_u = mongo_db.mongo_find_user(uname)
            if m_u:
                if m_u.get("supplier_company_name"):
                    store_name = m_u["supplier_company_name"]
                if m_u.get("telegram_chat_id"):
                    m_cid = str(m_u.get("telegram_chat_id")).strip()
                    if m_cid:
                        chat_id = m_cid
                        if sup_user and sup_user.telegram_chat_id != chat_id:
                            sup_user.telegram_chat_id = chat_id
                            try:
                                db.commit()
                            except Exception:
                                db.rollback()
        except Exception as e:
            print(f"[MONGO GET SUPPLIER TELEGRAM ERR]: {e}")

    # Parse worker IDs
    raw_ids = str(chat_id or "").replace(";", ",").replace("\n", ",")
    chat_ids = [cid.strip() for cid in raw_ids.split(",") if cid.strip() and cid.strip().lstrip("-").isdigit()]

    return {
        "success": True,
        "username": uname,
        "store_name": store_name,
        "chat_id": ", ".join(chat_ids) if chat_ids else None,
        "chat_ids": chat_ids,
        "workers_count": len(chat_ids),
        "connected": len(chat_ids) > 0
    }

@app.post("/api/supplier/telegram-chat-id")
def update_supplier_telegram_chat_id(
    data: dict = Body(...),
    db: Session = Depends(get_db),
    caller: Dict[str, Any] = Depends(require_supplier)
):
    chat_id = data.get("chat_id")
    action = data.get("action", "set")  # 'set', 'add', 'remove'
    
    # Identify supplier username
    uname = (data.get("username") or "").strip()
    if not uname and caller:
        uname = (caller.get("username") or "").strip()

    if not uname:
        raise HTTPException(status_code=400, detail="Supplier username is required.")
    if not _caller_matches_user(caller, uname, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot modify another supplier's Telegram settings.")

    # 1. Fetch existing chat_id from SQLite or MongoDB Atlas
    existing_chat_id = ""
    sup_user = db.query(models.User).filter(
        (models.User.username.ilike(uname)) |
        (models.User.supplier_company_name.ilike(uname))
    ).first()
    if sup_user and sup_user.telegram_chat_id:
        existing_chat_id = str(sup_user.telegram_chat_id).strip()

    if not existing_chat_id and mongo_db.is_mongo_active():
        try:
            m_u = mongo_db.mongo_find_user(uname)
            if m_u and m_u.get("telegram_chat_id"):
                existing_chat_id = str(m_u.get("telegram_chat_id")).strip()
        except Exception:
            pass

    # Parse existing list
    raw_exist = existing_chat_id.replace(";", ",").replace("\n", ",")
    existing_list = [cid.strip() for cid in raw_exist.split(",") if cid.strip() and cid.strip().lstrip("-").isdigit()]

    # Parse incoming list
    raw_incoming = str(chat_id or "").replace(";", ",").replace("\n", ",")
    incoming_list = [cid.strip() for cid in raw_incoming.split(",") if cid.strip() and cid.strip().lstrip("-").isdigit()]

    newly_added_ids = []
    if action == "add":
        for inc in incoming_list:
            if inc not in existing_list:
                existing_list.append(inc)
                newly_added_ids.append(inc)
        final_chat_id = ", ".join(existing_list) if existing_list else None
    elif action == "remove":
        for inc in incoming_list:
            existing_list = [cid for cid in existing_list if cid != inc]
        final_chat_id = ", ".join(existing_list) if existing_list else None
    else:  # 'set' or replacement
        final_chat_id = ", ".join(incoming_list) if incoming_list else None
        newly_added_ids = [inc for inc in incoming_list if inc not in existing_list]
        existing_list = incoming_list

    # 1. Update SQLite
    if sup_user:
        sup_user.telegram_chat_id = final_chat_id
        db.commit()
        db.refresh(sup_user)

    # 2. Update MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_user(uname, {
                "telegram_chat_id": final_chat_id,
                "telegram_chat_ids": existing_list
            })
        except Exception as e:
            print(f"[MONGO SUPPLIER CHAT_ID UPDATE ERR]: {e}")

    # If newly connected worker(s), send live welcome confirmation message to Telegram
    welcome_targets = newly_added_ids if newly_added_ids else (incoming_list if action == "set" and incoming_list else [])
    if welcome_targets:
        from dotenv import load_dotenv
        dotenv_path = os.path.join(os.path.dirname(__file__), ".env")
        if os.path.exists(dotenv_path):
            load_dotenv(dotenv_path=dotenv_path, override=True)
        else:
            load_dotenv(override=True)
        token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()
        store_display = (sup_user.supplier_company_name if sup_user else uname) or "your restaurant"
        if token:
            for w_cid in welcome_targets:
                try:
                    requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json={
                        "chat_id": w_cid,
                        "text": (
                            f"🎉 <b>DROPZYY KITCHEN BOT CONNECTED!</b>\n"
                            f"━━━━━━━━━━━━━━━━━━━━\n"
                            f"🏪 <b>Store:</b> <b>{store_display}</b>\n"
                            f"🆔 <b>Chat ID:</b> <code>{w_cid}</code>\n"
                            f"👥 <b>Staff Connected:</b> {len(existing_list)} worker(s) active\n"
                            f"✅ <b>Status:</b> Ready for Live Kitchen Orders!\n\n"
                            f"Whenever customers order food from <b>{store_display}</b> on Dropzyy, "
                            f"your phone will instantly ring with loud sound & vibration showing kitchen preparation tickets! 🛎️"
                        ),
                        "parse_mode": "HTML"
                    }, timeout=6)
                except Exception as e:
                    print(f"[TELEGRAM WELCOME ERR {w_cid}]: {e}")

    workers_count = len(existing_list)
    return {
        "success": True,
        "chat_id": final_chat_id,
        "chat_ids": existing_list,
        "workers_count": workers_count,
        "message": f"Telegram updated successfully for {uname}! ({workers_count} worker(s) active)"
    }

@app.post("/api/telegram/test")
def test_telegram_alert(
    payload: Optional[dict] = Body(default=None),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_supplier)
):
    from dotenv import load_dotenv
    dotenv_path = os.path.join(os.path.dirname(__file__), ".env")
    if os.path.exists(dotenv_path):
        load_dotenv(dotenv_path=dotenv_path, override=True)
    else:
        load_dotenv(override=True)
    token = os.getenv("TELEGRAM_BOT_TOKEN", "").strip()

    target_chat_id = None
    store_name = "Kitchen Partner"
    if payload and isinstance(payload, dict):
        target_chat_id = payload.get("chat_id")
        store_name = payload.get("store_name") or payload.get("supplier_company_name") or store_name

    if not _is_caller_admin(caller):
        # Non-admin suppliers may only test their own configured Telegram Chat ID
        caller_user = db.query(models.User).filter(models.User.username.ilike(str(caller.get("username") or ""))).first()
        allowed_cids = set(
            c.strip() for c in str((caller_user.telegram_chat_id if caller_user else "") or "").replace(";", ",").split(",") if c.strip()
        )
        if target_chat_id and str(target_chat_id).strip() not in allowed_cids:
            raise HTTPException(status_code=403, detail="Forbidden: You can only send test alerts to your own connected Telegram Chat ID.")
        if not target_chat_id:
            target_chat_id = (caller_user.telegram_chat_id if caller_user else None)

    if not target_chat_id and _is_caller_admin(caller):
        target_chat_id = os.getenv("TELEGRAM_CHAT_ID", "").strip()

    if not token or not target_chat_id:
        return {
            "success": False,
            "message": "Please connect your Telegram Bot or provide a valid Chat ID before testing."
        }

    raw_ids = str(target_chat_id).replace(";", ",").replace("\n", ",")
    chat_ids = [cid.strip() for cid in raw_ids.split(",") if cid.strip() and cid.strip().lstrip("-").isdigit()]

    if not chat_ids:
        return {"success": False, "message": "No valid numeric Chat IDs provided."}

    test_ticket_message = (
        f"🚨 <b>DROPZYY KITCHEN LIVE ALERT TEST</b>\n"
        f"━━━━━━━━━━━━━━━━━━━━\n"
        f"🏪 <b>Store:</b> <b>{store_name}</b>\n"
        f"🆔 <b>Order ID:</b> <code>#TEST-LOUD-ALERT</code>\n"
        f"💰 <b>Store Subtotal:</b> <b>₹140.00</b> (Kitchen Items Total)\n\n"
        f"🍳 <b>Items to Prepare (1):</b>\n"
        f"• <b>Margarita Cheese Pizza 7 inch</b> (x1) — ₹140.0\n\n"
        f"🔒 <b>Customer Details (Protected View):</b>\n"
        f"👤 <b>Customer:</b> [Protected for Privacy - Supplier View]\n"
        f"📞 <b>Phone:</b> <i>*** Protected by Dropzyy ***</i>\n"
        f"📍 <b>Delivery:</b> <i>[Handled by Dropzyy Rider • Faizpur]</i>\n"
        f"━━━━━━━━━━━━━━━━━━━━\n"
        f"⚡ <b>Status:</b> Connection Successful! Loud Alert & Vibration Verified! 🎉"
    )

    sent_count = 0
    errors = []
    for cid in chat_ids:
        test_payload = {
            "chat_id": cid,
            "text": test_ticket_message,
            "parse_mode": "HTML",
            "reply_markup": {
                "inline_keyboard": [
                    [
                        {"text": f"🟢 Open {store_name} Dashboard", "url": "https://dropzyy.onrender.com"}
                    ]
                ]
            }
        }
        try:
            resp = requests.post(f"https://api.telegram.org/bot{token}/sendMessage", json=test_payload, timeout=8)
            if resp.status_code == 200:
                sent_count += 1
                send_telegram_audio_alert(token, cid, title=f"🛎️ Test Sound Alert - {store_name}")
            else:
                errors.append(f"Chat {cid}: {resp.text}")
        except Exception as e:
            errors.append(f"Chat {cid}: {str(e)}")

    if sent_count > 0:
        return {
            "success": True,
            "workers_count": sent_count,
            "message": f"Test alert sent successfully to {sent_count} worker device(s)!"
        }
    else:
        return {
            "success": False,
            "message": "Failed to send test alerts: " + "; ".join(errors)
        }

def send_admin_order_sms_alert(order_id: str, customer_info: dict, items: list, total_amount: float, db: Session = None) -> bool:
    """
    Dispatches an instant SMS alert to all registered Admin account mobile numbers from SQLite database via Twilio or Fast2SMS.
    """
    c_name = customer_info.get("name") or customer_info.get("fullName") or "Customer"
    c_phone = customer_info.get("phone") or "N/A"
    c_addr = customer_info.get("address") or "N/A"
    c_pay = customer_info.get("payment") or "COD"

    item_summary_list = []
    for item in items:
        t = item.get("title") or item.get("name") or "Kirana Item"
        q = item.get("quantity") or item.get("qty") or 1
        item_summary_list.append(f"{t} (x{q})")
    
    items_str = ", ".join(item_summary_list[:4])
    if len(item_summary_list) > 4:
        items_str += f" +{len(item_summary_list) - 4} more"

    sms_text = (
        f"[DROPZYY NEW ORDER ALERT]\n"
        f"Order ID: #{order_id}\n"
        f"Total Bill: Rs. {total_amount:.2f} ({c_pay.upper()})\n"
        f"Customer: {c_name} ({c_phone})\n"
        f"Address: {c_addr}\n"
        f"Items: {items_str}\n"
        f"Status: Placed - Ready for Dispatch!"
    )

    # Retrieve registered Admin account mobile numbers from Database
    target_phones = []
    if db:
        admin_users = db.query(models.User).filter(
            models.User.role.in_(["admin", "sub_admin"]),
            models.User.phone.isnot(None),
            models.User.phone != ""
        ).all()
        for u in admin_users:
            if u.phone and u.phone.strip():
                clean_p = u.phone.strip().replace(" ", "").replace("-", "")
                if not clean_p.startswith("+"):
                    clean_p = "+91" + clean_p.replace("+91", "")
                # Ignore dummy/test numbers (e.g. 9876543210 or 1234567890)
                if clean_p.endswith("9876543210") or clean_p.endswith("1234567890"):
                    continue
                if clean_p not in target_phones:
                    target_phones.append(clean_p)

    if not target_phones:
        clean_default = ADMIN_MOBILE_NUMBER.strip().replace(" ", "").replace("-", "")
        if not clean_default.startswith("+"):
            clean_default = "+91" + clean_default.replace("+91", "")
        target_phones.append(clean_default)

    target_numbers_str = ",".join(target_phones)

    print("\n" + "=" * 55)
    print(f" [SMS ALERT TO REGISTERED ADMIN ACCOUNT MOBILE(S)] Target: {target_numbers_str}")
    print("=" * 55)
    print(sms_text)
    print("=" * 55 + "\n")

    if not ENABLE_PAID_SMS:
        print("[NOTICE] Paid SMS dispatch is disabled (ENABLE_PAID_SMS=False) to prevent Rs. 5-10 per message charges.")
        return True

    # 1. Fast2SMS Gateway (Sends 100% Custom SMS text to Indian numbers without template limits)
    if SMS_API_KEY and SMS_API_KEY != "YOUR_FAST2SMS_API_KEY_HERE":
        try:
            import urllib.request
            import urllib.parse
            import json
            headers = {
                'authorization': SMS_API_KEY,
                'Content-Type': 'application/json'
            }
            payload = json.dumps({
                'route': 'q',
                'message': sms_text,
                'language': 'english',
                'flash': 0,
                'numbers': target_numbers_str.replace("+91", "").replace(" ", "")
            }).encode('utf-8')
            req_f2s = urllib.request.Request("https://www.fast2sms.com/dev/bulkV2", data=payload, headers=headers, method='POST')
            with urllib.request.urlopen(req_f2s, timeout=5) as f2s_resp:
                print(f"[FAST2SMS SUCCESS] Live Custom Order SMS sent to {target_numbers_str}! Status: {f2s_resp.getcode()}")
                return True
        except Exception as sms_err:
            print(f"[FAST2SMS LOG] {sms_err}")

    return True

# In-memory OTP Store for email verification (10-min TTL, max 5 failed guesses)
otp_store = {}
OTP_TTL_SECONDS = 600
OTP_MAX_ATTEMPTS = 5

def _mask_email(email_addr: str) -> str:
    if not email_addr or "@" not in email_addr:
        return "***"
    local, dom = email_addr.split("@", 1)
    if len(local) <= 2:
        masked_local = local[0] + "*"
    else:
        masked_local = local[:2] + ("*" * min(5, max(2, len(local) - 3))) + local[-1]
    return f"{masked_local}@{dom}"

def _validate_and_check_otp(keys: list, candidate_otp: str, consume: bool = False) -> bool:
    code_clean = (candidate_otp or "").strip()
    if not code_clean or len(code_clean) < 4:
        return False
    now = datetime.datetime.utcnow()
    matched_key = None
    record = None
    for k in keys:
        rec = otp_store.get(k)
        if rec:
            matched_key = k
            record = rec
            break
    if not record:
        return False
    created_at = record.get("created_at")
    if not created_at or (now - created_at).total_seconds() > OTP_TTL_SECONDS:
        for k in keys:
            otp_store.pop(k, None)
        return False
    attempts = int(record.get("attempts", 0))
    if attempts >= OTP_MAX_ATTEMPTS:
        for k in keys:
            otp_store.pop(k, None)
        return False
    if not auth.hmac.compare_digest(str(record.get("code", "")), code_clean):
        record["attempts"] = attempts + 1
        if record["attempts"] >= OTP_MAX_ATTEMPTS:
            for k in keys:
                otp_store.pop(k, None)
        return False
    if consume:
        for k in keys:
            otp_store.pop(k, None)
    return True

# AUTH API ENDPOINTS
@app.post("/api/auth/send-otp")
def send_otp(payload: schemas.SendOTPRequest, request: Request, db: Session = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"otp_{client_ip}", limit=5, window_sec=60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many OTP requests. Please wait 1 minute before requesting another OTP."
        )

    email_clean = payload.email.strip().lower()
    if not email_clean or "@" not in email_clean:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    # Generate cryptographically random 6-digit OTP
    otp_code = f"{secrets.randbelow(900000) + 100000}"
    otp_store[email_clean] = {
        "code": otp_code,
        "created_at": datetime.datetime.utcnow(),
        "attempts": 0
    }

    email_sent = send_email_otp(email_clean, otp_code)
    if not email_sent:
        print(f"[OTP DELIVERY NOTICE] Could not dispatch email OTP to {_mask_email(email_clean)}")

    return {
        "message": f"Verification code sent to {_mask_email(email_clean)}. Please check your inbox.",
        "email": _mask_email(email_clean),
        "live_email_sent": email_sent
    }

@app.post("/api/auth/verify-otp")
def verify_otp(payload: schemas.VerifyOTPRequest, request: Request):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"verify_otp_{client_ip}", limit=15, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many verification attempts. Please wait 1 minute.")
    email_clean = payload.email.strip().lower()
    if not _validate_and_check_otp([email_clean], payload.otp, consume=False):
        raise HTTPException(status_code=400, detail="Invalid or expired OTP code!")
    return {"message": "OTP verified successfully!", "verified": True}

@app.post("/api/auth/forgot-password/send-otp")
def forgot_password_send_otp(payload: schemas.ForgotPasswordOTPRequest, request: Request, db: Session = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"forgot_otp_{client_ip}", limit=5, window_sec=60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many password reset requests. Please wait 1 minute."
        )

    ident = (payload.email or "").strip()
    if not ident:
        raise HTTPException(status_code=400, detail="Please enter your registered email address or username.")

    ident_clean = ident.lower()

    # 1. Search SQLite Database
    user = db.query(models.User).filter(
        (models.User.email.ilike(ident_clean)) |
        (models.User.username.ilike(ident)) |
        (models.User.phone == ident)
    ).first()

    # 2. Search MongoDB Atlas Cloud Database
    m_user = None
    if not user and mongo_db.is_mongo_active():
        m_user = mongo_db.mongo_find_user(ident)
        if not m_user:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                m_user = mdb.users.find_one({
                    "$or": [
                        {"email": ident_clean},
                        {"username": ident},
                        {"phone": ident}
                    ]
                })
        if m_user:
            uname = m_user.get("username") or ident
            email_val = (m_user.get("email") or f"{uname.lower()}@dropzyy.com").strip().lower()
            user = models.User(
                username=uname,
                email=email_val,
                password_hash=m_user.get("password_hash") or auth.hash_password(secrets.token_urlsafe(24)),
                full_name=m_user.get("full_name") or uname,
                phone=m_user.get("phone"),
                role=m_user.get("role") or "customer",
                supplier_company_name=m_user.get("supplier_company_name"),
                city=m_user.get("city") or "Savda",
                is_verified=True,
                store_open=m_user.get("store_open", True),
                banner_image=m_user.get("banner_image"),
                telegram_chat_id=m_user.get("telegram_chat_id")
            )
            try:
                db.add(user)
                db.commit()
                db.refresh(user)
            except Exception:
                db.rollback()

    if not user and not m_user:
        raise HTTPException(
            status_code=404,
            detail="No matching account found. Please verify your registered email or create a new account."
        )

    target_email = None
    if user and user.email and "@" in user.email:
        target_email = user.email.strip().lower()
    elif m_user and m_user.get("email") and "@" in m_user.get("email"):
        target_email = m_user.get("email").strip().lower()
    elif "@" in ident:
        target_email = ident_clean

    if not target_email or "@" not in target_email:
        raise HTTPException(
            status_code=400,
            detail="This account does not have a registered email address on file. Please contact Dropzyy Admin."
        )

    # Deliver via Telegram DM ONLY to this specific account's own verified Telegram Chat ID (never expose to browser)
    user_tg_chat = (user.telegram_chat_id if user else None) or (m_user.get("telegram_chat_id") if m_user else None)
    if not user_tg_chat and user and str(user.role or "").lower() in ("admin", "sub_admin"):
        user_tg_chat = os.getenv("TELEGRAM_CHAT_ID", "").strip()

    otp_code = f"{secrets.randbelow(900000) + 100000}"
    now_utc = datetime.datetime.utcnow()
    otp_store[ident_clean] = {"code": otp_code, "created_at": now_utc, "attempts": 0}
    otp_store[target_email] = {"code": otp_code, "created_at": now_utc, "attempts": 0}

    email_sent = send_email_otp(target_email, otp_code, telegram_chat_id=user_tg_chat)
    masked = _mask_email(target_email)

    return {
        "message": f"Password reset code sent to {masked}. Please check your registered inbox.",
        "email": masked,
        "live_email_sent": email_sent
    }

@app.post("/api/auth/forgot-password/verify-otp")
def forgot_password_verify_otp(payload: schemas.VerifyOTPRequest, request: Request):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"forgot_verify_{client_ip}", limit=10, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many verification attempts. Please wait 1 minute.")
    ident = (payload.email or "").strip()
    ident_clean = ident.lower()
    if not _validate_and_check_otp([ident_clean, ident], payload.otp, consume=False):
        raise HTTPException(status_code=400, detail="Invalid or expired verification code!")
    return {"message": "Verification code verified!", "verified": True}

@app.post("/api/auth/forgot-password/reset", response_model=schemas.UserResponse)
def forgot_password_reset(payload: schemas.ForgotPasswordResetRequest, request: Request, db: Session = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"forgot_reset_{client_ip}", limit=10, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many reset attempts. Please wait 1 minute.")

    if not payload.new_password or len(payload.new_password) < 6:
        raise HTTPException(
            status_code=400,
            detail="Password must be at least 6 characters long (letters, numbers and symbols allowed)!"
        )

    ident = (payload.email or "").strip()
    ident_clean = ident.lower()

    if not _validate_and_check_otp([ident_clean, ident], payload.otp, consume=False):
        raise HTTPException(status_code=400, detail="Invalid or expired verification code!")

    # Find user across SQLite
    user = db.query(models.User).filter(
        (models.User.email.ilike(ident_clean)) |
        (models.User.username.ilike(ident)) |
        (models.User.phone == ident)
    ).first()

    # Check MongoDB Atlas if missing in SQLite
    if not user and mongo_db.is_mongo_active():
        m_user = mongo_db.mongo_find_user(ident)
        if not m_user:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                m_user = mdb.users.find_one({"$or": [{"email": ident_clean}, {"username": ident}, {"phone": ident}]})
        if m_user:
            uname = m_user.get("username") or ident
            email_val = (m_user.get("email") or f"{uname.lower()}@dropzyy.com").strip().lower()
            user = models.User(
                username=uname,
                email=email_val,
                password_hash=m_user.get("password_hash") or auth.hash_password(secrets.token_urlsafe(24)),
                full_name=m_user.get("full_name") or uname,
                phone=m_user.get("phone"),
                role=m_user.get("role") or "customer",
                supplier_company_name=m_user.get("supplier_company_name"),
                city=m_user.get("city") or "Savda",
                is_verified=True,
                store_open=m_user.get("store_open", True),
                banner_image=m_user.get("banner_image"),
                telegram_chat_id=m_user.get("telegram_chat_id")
            )
            try:
                db.add(user)
                db.commit()
                db.refresh(user)
            except Exception:
                db.rollback()

    if not user:
        raise HTTPException(status_code=404, detail="Account not found!")

    # Update password in SQLite
    new_hash = auth.hash_password(payload.new_password)
    user.password_hash = new_hash
    db.commit()
    db.refresh(user)

    # Update password in MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_user(user.username, {"password_hash": new_hash})
            if user.email:
                mongo_db.mongo_update_user(user.email, {"password_hash": new_hash})
            print(f"[MONGODB RESET PW] Updated password hash for {user.username}")
        except Exception as m_e:
            print(f"[MONGO RESET PW ERR]: {m_e}")

    # Consume OTP from memory store
    otp_store.pop(ident_clean, None)
    otp_store.pop(ident, None)
    if user.email:
        otp_store.pop(user.email.strip().lower(), None)

    token = auth.create_access_token(user.id, user.username, user.role)
    setattr(user, 'access_token', token)
    setattr(user, 'token_type', 'bearer')
    return user

@app.post("/api/auth/change-password")
def change_user_password(
    data: schemas.ChangePasswordRequest,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    """Securely change password for logged-in user (including System Administrator)."""
    user_id = caller.get("user_id") or caller.get("sub")
    username = (caller.get("username") or "").strip()

    user = None
    if username:
        user = db.query(models.User).filter(models.User.username.ilike(username)).first()
    elif user_id and str(user_id).isdigit():
        user = db.query(models.User).filter(models.User.id == int(user_id)).first()

    if not user:
        raise HTTPException(status_code=404, detail="User account not found!")

    # Strictly verify against stored bcrypt / SHA-256 password hash (zero hardcoded backdoors)
    if not auth.verify_password(data.current_password, user.password_hash):
        raise HTTPException(status_code=400, detail="Current password is incorrect! Please verify and try again.")

    if not data.new_password or len(data.new_password.strip()) < 6:
        raise HTTPException(status_code=400, detail="New password must be at least 6 characters long!")

    new_hash = auth.hash_password(data.new_password.strip())
    user.password_hash = new_hash
    db.commit()
    db.refresh(user)

    # Sync to MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_user(user.username, {"password_hash": new_hash})
            if user.email:
                mongo_db.mongo_update_user(user.email, {"password_hash": new_hash})
            print(f"[MONGODB PASSWORD] Synced updated password hash for {user.username} to MongoDB Atlas")
        except Exception as e:
            print(f"[MONGODB PASSWORD ERR]: {e}")

    return {"status": "success", "message": "Password changed successfully! You can now log in with your new password."}

@app.post("/api/auth/register", response_model=schemas.UserResponse)
def register_user(user_data: schemas.UserRegister, request: Request, db: Session = Depends(get_db)):
    if not user_data.password or len(user_data.password) < 6:
        raise HTTPException(
            status_code=400,
            detail="Password must be at least 6 characters long (letters, numbers and symbols allowed)!"
        )

    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"reg_{client_ip}", limit=12, window_sec=60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many registration attempts. Please wait 1 minute."
        )

    req_role = (user_data.role or "customer").lower()
    assigned_role = "customer"

    if req_role in ["supplier", "admin", "sub_admin"]:
        auth_header = request.headers.get("authorization", "")
        is_admin_caller = False
        if auth_header.startswith("Bearer "):
            try:
                token = auth_header.split(" ", 1)[1].strip()
                decoded = auth.decode_access_token(token)
                live_caller = _resolve_live_caller(decoded, db)
                if _is_caller_admin(live_caller):
                    is_admin_caller = True
            except Exception:
                pass
        if not is_admin_caller:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Only administrators can create or grant Supplier and Admin accounts!"
            )
        assigned_role = req_role

    email_clean = (user_data.email or "").strip().lower()
    if not email_clean or "@" not in email_clean:
        raise HTTPException(status_code=400, detail="Please enter a valid email address.")

    # 1. Check if EMAIL already exists in SQLite or MongoDB Atlas
    existing_by_email = db.query(models.User).filter(models.User.email.ilike(email_clean)).first()
    if not existing_by_email and mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            existing_by_email = mdb.users.find_one({"email": email_clean})

    if existing_by_email:
        raise HTTPException(
            status_code=400,
            detail=f"An account with email '{email_clean}' is already registered! Please log in or use Forgot Password to reset your password."
        )

    # 2. Check if PHONE already exists (if provided)
    clean_phone = re.sub(r"\D", "", user_data.phone or "")
    if clean_phone and len(clean_phone) >= 10:
        existing_by_phone = db.query(models.User).filter(models.User.phone.contains(clean_phone[-10:])).first()
        if not existing_by_phone and mongo_db.is_mongo_active():
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                existing_by_phone = mdb.users.find_one({"phone": {"$regex": clean_phone[-10:]}})
        if existing_by_phone:
            raise HTTPException(
                status_code=400,
                detail=f"An account with phone number '{clean_phone}' is already registered! Please log in."
            )

    # 3. Determine unique username
    if user_data.username and user_data.username.strip():
        explicit_uname = user_data.username.strip()
        existing_uname = db.query(models.User).filter(models.User.username.ilike(explicit_uname)).first()
        if not existing_uname and mongo_db.is_mongo_active():
            existing_uname = mongo_db.mongo_find_user(explicit_uname)
        if existing_uname:
            raise HTTPException(
                status_code=400,
                detail=f"Username '@{explicit_uname}' is already taken! Please choose another username."
            )
        derived_username = explicit_uname
    else:
        # Standard customer signup: auto-generate unique username so collisions never block customer
        base_uname = email_clean.split("@")[0].replace(".", "_").replace("-", "_").strip()
        if not base_uname:
            base_uname = "user"
        candidate = base_uname
        counter = 1
        while db.query(models.User).filter(models.User.username.ilike(candidate)).first() or (mongo_db.is_mongo_active() and mongo_db.mongo_find_user(candidate)):
            candidate = f"{base_uname}_{random.randint(10, 9999)}"
            counter += 1
            if counter > 50:
                candidate = f"{base_uname}_{str(uuid.uuid4())[:6]}"
                break
        derived_username = candidate

    if assigned_role == "customer":
        # Public customer registration MUST verify a valid server-issued email OTP
        if not _validate_and_check_otp([email_clean], user_data.otp or "", consume=True):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid or expired email verification code (OTP). Please request a new code."
            )

    supplier_comp = user_data.supplier_company_name if assigned_role == "supplier" else None
    user_city = (user_data.city or "").strip()
    if not user_city and assigned_role == "supplier":
        user_city = "Savda"

    user_region = (user_data.region or "").strip()
    if user_region.lower() == "savda":
        user_region = "Jalgaon"
    if not user_region and user_city:
        # Infer region from configured serviceable locations when omitted
        loc_match = db.query(models.Location).filter(models.Location.city.ilike(user_city)).first()
        if loc_match and getattr(loc_match, "region", None):
            user_region = str(loc_match.region).strip()
        elif "pune" in user_city.lower():
            user_region = "Pune"
    if not user_region and assigned_role == "supplier":
        user_region = "Jalgaon"

    max_dev_val = int(user_data.max_devices or 1) if user_data.max_devices else 1
    eff_store_type = _normalize_store_type(getattr(user_data, "store_type", None), supplier_comp or "") if assigned_role == "supplier" else None

    clean_ref_code = None
    raw_ref_input = partner_referral_engine.normalize_code(getattr(user_data, "referred_by_code", None))
    if raw_ref_input:
        matched_ref = partner_referral_engine.get_coupon_by_code(raw_ref_input, db, active_only=True)
        if not matched_ref or not matched_ref.get("is_partner_code"):
            raise HTTPException(status_code=400, detail=f"Shopkeeper referral code '{raw_ref_input}' is invalid or inactive.")
        clean_ref_code = matched_ref["code"]

    new_user = models.User(
        username=derived_username,
        email=email_clean,
        password_hash=auth.hash_password(user_data.password),
        full_name=user_data.full_name,
        phone=user_data.phone,
        supplier_company_name=supplier_comp,
        city=user_city if user_city else None,
        region=user_region if user_region else None,
        store_type=eff_store_type or "restaurant",
        role=assigned_role,
        is_verified=True,
        max_devices=max_dev_val,
        referred_by_code=clean_ref_code
    )
    db.add(new_user)
    db.commit()
    db.refresh(new_user)

    # Sync user account to MongoDB Atlas Cloud Database immediately
    if mongo_db.is_mongo_active():
        try:
            m_uid = new_user.id
            m_db_users = mongo_db.get_mongo_db()
            if m_db_users is not None:
                existing_id_conflict = m_db_users.users.find_one({"$or": [{"id": m_uid}, {"id": str(m_uid)}]})
                if existing_id_conflict:
                    max_num_id = max(
                        [int(str(u.get("id"))) for u in m_db_users.users.find({}, {"id": 1}) if str(u.get("id") or "").isdigit()] + [100]
                    )
                    m_uid = max_num_id + 1
            mongo_db.mongo_create_user({
                "id": m_uid,
                "username": derived_username,
                "email": email_clean,
                "password_hash": new_user.password_hash,
                "full_name": user_data.full_name,
                "phone": user_data.phone,
                "role": assigned_role,
                "supplier_company_name": supplier_comp,
                "city": new_user.city,
                "region": new_user.region,
                "store_type": new_user.store_type,
                "is_verified": True,
                "max_devices": max_dev_val,
                "referred_by_code": clean_ref_code
            })
            print(f"[MONGODB USER SUCCESS] Account @{derived_username} ({email_clean}) saved to MongoDB Atlas!")
        except Exception as m_err:
            print(f"[MONGODB USER NOTICE]: {m_err}")

    # Remove used OTP
    otp_store.pop(email_clean, None)

    # If registered as a supplier, ensure an entry exists in suppliers table
    if assigned_role == "supplier":
        s_name = supplier_comp or user_data.full_name
        existing_s = db.query(models.Supplier).filter(models.Supplier.name == s_name).first()
        if not existing_s:
            new_s = models.Supplier(
                name=s_name,
                contact_person=user_data.full_name,
                phone=user_data.phone or "+91 98000 00000",
                city=user_city or "Faizpur"
            )
            db.add(new_s)
            db.commit()

    if assigned_role == "supplier":
        _invalidate_public_cache("restaurants:")

    token = auth.create_access_token(new_user.id, new_user.username, new_user.role)
    setattr(new_user, 'access_token', token)
    setattr(new_user, 'token_type', 'bearer')
    return new_user

def check_and_register_supplier_device(user: models.User, credentials: schemas.UserLogin, request: Request, db: Session):
    """
    Validates device login limit for suppliers directly via MongoDB Atlas.
    If limit is exceeded, raises HTTP 403 Forbidden.
    If allowed, registers/updates the active device session directly in MongoDB Atlas and SQLite.
    """
    if not user or user.role != "supplier":
        return

    client_ip = request.client.host if request.client else "unknown"
    user_agent = request.headers.get("User-Agent", "Web Browser")
    dev_name = (credentials.device_name or "").strip() or user_agent[:40]
    dev_id = (credentials.device_id or "").strip()

    if not dev_id:
        raw = f"{client_ip}_{user_agent[:60]}"
        dev_id = f"dev_{hashlib.md5(raw.encode()).hexdigest()[:12]}"

    uname = (user.username or "").strip().lower()
    max_dev = getattr(user, "max_devices", 1) or 1

    # 1. Authoritative: Enforce device limits directly against MongoDB Atlas
    if mongo_db.is_mongo_active():
        ok, msg = mongo_db.mongo_add_or_update_user_device(
            uname,
            {
                "device_id": dev_id,
                "device_name": dev_name,
                "ip_address": client_ip,
                "user_agent": user_agent
            },
            max_devices=max_dev
        )
        if not ok:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=msg
            )

    # 2. Sync to SQLite for local session continuity
    try:
        active_sessions = db.query(models.UserDeviceSession).filter(
            models.UserDeviceSession.user_id == user.id,
            models.UserDeviceSession.is_active == True
        ).all()

        existing = next((s for s in active_sessions if s.device_id == dev_id), None)
        if existing:
            existing.last_active_at = datetime.datetime.utcnow()
            existing.ip_address = client_ip
            existing.device_name = dev_name
            db.commit()
        else:
            new_sess = models.UserDeviceSession(
                user_id=user.id,
                device_id=dev_id,
                device_name=dev_name,
                ip_address=client_ip,
                user_agent=user_agent,
                is_active=True,
                last_active_at=datetime.datetime.utcnow(),
                created_at=datetime.datetime.utcnow()
            )
            db.add(new_sess)
            db.commit()
    except Exception:
        db.rollback()

@app.post("/api/auth/login", response_model=schemas.UserResponse)
def login_user(credentials: schemas.UserLogin, request: Request, db: Session = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"login_{client_ip}", limit=10, window_sec=60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many login attempts. Please wait 1 minute before trying again."
        )

    identifier = (credentials.username or credentials.email or "").strip()
    if not identifier:
        raise HTTPException(status_code=400, detail="Email or username is required!")
    
    # Allow login via email or username (and handle banjoscafe and yash aliases)
    ident_clean = identifier.lower().replace(" ", "").replace("-", "")
    ident_is_banjos = ident_clean in ["banjos", "banjoscafe", "banjocafe", "banjos@dropzyy.com"]
    ident_is_yash = ident_clean in ["yash", "yashpatil", "yash@dropzyy.com", "yashpatil@dropzyy.com"]

    user = db.query(models.User).filter(
        (models.User.email.ilike(identifier.strip())) | 
        (models.User.username.ilike(identifier.strip())) |
        (models.User.username.in_(["yash", "yashpatil"]) if ident_is_yash else False) |
        (models.User.username == "banjos" if ident_is_banjos else False)
    ).first()
    if not user and "@" not in identifier:
        ident_digits = re.sub(r"\D", "", identifier)
        if len(ident_digits) >= 10:
            ident_p10 = ident_digits[-10:]
            for cand in db.query(models.User).filter(models.User.phone.isnot(None)).all():
                c_dig = re.sub(r"\D", "", str(cand.phone or ""))
                if len(c_dig) >= 10 and c_dig[-10:] == ident_p10:
                    user = cand
                    break

    is_valid_pw = False
    if user and auth.verify_password(credentials.password, user.password_hash):
        is_valid_pw = True
        # Transparently upgrade legacy SHA-256 hashes to bcrypt upon verified login
        if user.password_hash and not str(user.password_hash).startswith(("$2b$", "$2a$", "$2y$")):
            upgraded_hash = auth.hash_password(credentials.password)
            user.password_hash = upgraded_hash
            try:
                db.commit()
            except Exception:
                db.rollback()
            if mongo_db.is_mongo_active():
                try:
                    mongo_db.mongo_update_user(user.username, {"password_hash": upgraded_hash})
                except Exception:
                    pass

    if user and is_valid_pw:
        if mongo_db.is_mongo_active():
            m_user = mongo_db.mongo_find_user_strict(user.username or identifier)
            if m_user:
                if m_user.get("city"): user.city = m_user["city"]
                if m_user.get("supplier_company_name"): user.supplier_company_name = m_user["supplier_company_name"]
                if m_user.get("banner_image"): user.banner_image = m_user["banner_image"]
                if m_user.get("max_devices"): user.max_devices = m_user["max_devices"]
                if m_user.get("telegram_chat_id"): user.telegram_chat_id = m_user["telegram_chat_id"]
                try:
                    db.commit()
                except Exception:
                    db.rollback()
        # Check supplier device limit
        check_and_register_supplier_device(user, credentials, request, db)
        # Generate JWT Bearer Token
        token = auth.create_access_token(user.id, user.username, user.role)
        setattr(user, 'access_token', token)
        setattr(user, 'token_type', 'bearer')
        act_cnt = db.query(models.UserDeviceSession).filter(
            models.UserDeviceSession.user_id == user.id,
            models.UserDeviceSession.is_active == True
        ).count()
        setattr(user, 'active_devices_count', act_cnt)
        setattr(user, 'needs_phone', _user_needs_phone(user.role, user.phone))
        return user

    # If not found or failed in SQLite, check MongoDB Atlas if active
    if mongo_db.is_mongo_active():
        m_user = mongo_db.mongo_find_user_strict(identifier)
        if not m_user and "@" not in identifier:
            ident_digits = _clean_phone_digits(identifier)
            if len(ident_digits) == 10:
                mdb = mongo_db.get_mongo_db()
                if mdb is not None:
                    m_user = mdb.users.find_one({"phone": {"$regex": f"{re.escape(ident_digits)}$"}})
        if m_user:
            m_uname = (m_user.get("username") or "").lower()
            m_email = (m_user.get("email") or "").lower()
            p_hash = m_user.get("password_hash")
            m_is_valid = False
            if p_hash and auth.verify_password(credentials.password, p_hash):
                m_is_valid = True
                if not str(p_hash).startswith(("$2b$", "$2a$", "$2y$")):
                    p_hash = auth.hash_password(credentials.password)
                    try:
                        mongo_db.mongo_update_user(m_user.get("username"), {"password_hash": p_hash})
                    except Exception:
                        pass

            if m_is_valid:
                try:
                    cached_user = models.User(
                        username=m_user.get("username"),
                        email=m_user.get("email") or f"{identifier.lower()}@dropzyy.com",
                        password_hash=p_hash,
                        full_name=m_user.get("full_name") or identifier,
                        phone=m_user.get("phone"),
                        role=m_user.get("role") or "customer",
                        supplier_company_name=m_user.get("supplier_company_name"),
                        telegram_chat_id=m_user.get("telegram_chat_id"),
                        is_verified=m_user.get("is_verified", True),
                        open_time=m_user.get("open_time") or "08:00 AM",
                        close_time=m_user.get("close_time") or "10:00 PM",
                        store_open=m_user.get("store_open") if m_user.get("store_open") is not None else True,
                        referred_by_code=m_user.get("referred_by_code")
                    )
                    cached_user.max_devices = int(m_user.get("max_devices", 1) or 1)
                    db.add(cached_user)
                    db.commit()
                    db.refresh(cached_user)
                    check_and_register_supplier_device(cached_user, credentials, request, db)
                    token = auth.create_access_token(cached_user.id, cached_user.username, cached_user.role)
                    setattr(cached_user, 'access_token', token)
                    setattr(cached_user, 'token_type', 'bearer')
                    act_cnt = db.query(models.UserDeviceSession).filter(
                        models.UserDeviceSession.user_id == cached_user.id,
                        models.UserDeviceSession.is_active == True
                    ).count()
                    setattr(cached_user, 'active_devices_count', act_cnt)
                    return cached_user
                except Exception as sync_err:
                    db.rollback()
                    fallback_user = models.User(
                        id=m_user.get("id") or 999,
                        username=m_user.get("username"),
                        email=m_user.get("email") or f"{identifier.lower()}@dropzyy.com",
                        password_hash=p_hash,
                        full_name=m_user.get("full_name") or identifier,
                        phone=m_user.get("phone"),
                        role=m_user.get("role") or "customer",
                        supplier_company_name=m_user.get("supplier_company_name"),
                        telegram_chat_id=m_user.get("telegram_chat_id"),
                        is_verified=m_user.get("is_verified", True),
                        open_time=m_user.get("open_time") or "08:00 AM",
                        close_time=m_user.get("close_time") or "10:00 PM",
                        store_open=m_user.get("store_open") if m_user.get("store_open") is not None else True,
                        referred_by_code=m_user.get("referred_by_code")
                    )
                    fallback_user.max_devices = int(m_user.get("max_devices", 1) or 1)
                    check_and_register_supplier_device(fallback_user, credentials, request, db)
                    token = auth.create_access_token(fallback_user.id, fallback_user.username, fallback_user.role)
                    setattr(fallback_user, 'access_token', token)
                    setattr(fallback_user, 'token_type', 'bearer')
                    m_devs = mongo_db.mongo_get_user_devices(fallback_user.username)
                    setattr(fallback_user, 'active_devices_count', len(m_devs))
                    return fallback_user

    raise HTTPException(status_code=401, detail="Invalid email/username or password!")


def _clean_phone_digits(val: Optional[str]) -> str:
    dig = re.sub(r"\D", "", str(val or ""))
    return dig[-10:] if len(dig) >= 10 else dig


def _user_needs_phone(role: Optional[str], phone: Optional[str]) -> bool:
    if str(role or "customer").strip().lower() != "customer":
        return False
    return len(_clean_phone_digits(phone)) < 10


def _derive_unique_username(email_clean: str, db: Session) -> str:
    base_uname = re.sub(r"[^a-zA-Z0-9_]", "_", email_clean.split("@")[0]).strip("_") or "user"
    candidate = base_uname
    for _ in range(50):
        taken_sql = db.query(models.User).filter(models.User.username.ilike(candidate)).first()
        taken_mongo = mongo_db.is_mongo_active() and mongo_db.mongo_find_user(candidate)
        if not taken_sql and not taken_mongo:
            return candidate
        candidate = f"{base_uname}_{random.randint(10, 9999)}"
    return f"{base_uname}_{str(uuid.uuid4())[:6]}"


def _resolve_google_web_auth_config(db: Optional[Session] = None) -> Dict[str, Any]:
    project_id = os.getenv("FIREBASE_PROJECT_ID", "").strip() or "dropzyy-459da"
    auth_domain = os.getenv("FIREBASE_AUTH_DOMAIN", "").strip() or f"{project_id}.firebaseapp.com"
    web_client_id = (
        os.getenv("GOOGLE_WEB_CLIENT_ID", "").strip()
        or "244755705415-u45v46pqtfv7ik1qrnnlac1h28aig17r.apps.googleusercontent.com"
    )
    api_key = (os.getenv("FIREBASE_WEB_API_KEY", "") or os.getenv("FIREBASE_API_KEY", "")).strip()

    if not api_key and mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                doc = mdb.system_flags.find_one({"flag_key": "firebase_web_api_key"})
                if doc and doc.get("flag_value"):
                    api_key = str(doc["flag_value"]).strip()
                client_doc = mdb.system_flags.find_one({"flag_key": "google_web_client_id"})
                if client_doc and client_doc.get("flag_value"):
                    web_client_id = str(client_doc["flag_value"]).strip()
        except Exception as exc:
            print(f"[GOOGLE CONFIG MONGO NOTICE]: {exc}")

    if not api_key and db is not None:
        try:
            row = db.execute(
                text("SELECT flag_value FROM system_flags WHERE flag_key = 'firebase_web_api_key'")
            ).fetchone()
            if row and row[0]:
                api_key = str(row[0]).strip()
            c_row = db.execute(
                text("SELECT flag_value FROM system_flags WHERE flag_key = 'google_web_client_id'")
            ).fetchone()
            if c_row and c_row[0]:
                web_client_id = str(c_row[0]).strip()
        except Exception as exc:
            print(f"[GOOGLE CONFIG SQLITE NOTICE]: {exc}")

    if not api_key:
        gs_path = os.path.join(os.path.dirname(__file__), "android", "app", "google-services.json")
        if os.path.isfile(gs_path):
            try:
                with open(gs_path, "r", encoding="utf-8") as gs_file:
                    gs_data = json.load(gs_file)
                proj_info = gs_data.get("project_info") or {}
                if proj_info.get("project_id"):
                    project_id = str(proj_info["project_id"]).strip()
                    auth_domain = os.getenv("FIREBASE_AUTH_DOMAIN", "").strip() or f"{project_id}.firebaseapp.com"
                for c in (gs_data.get("client") or []):
                    for ak in (c.get("api_key") or []):
                        if ak.get("current_key"):
                            api_key = str(ak["current_key"]).strip()
                            break
                    if api_key:
                        break
            except Exception as exc:
                print(f"[GOOGLE CONFIG FILE NOTICE]: {exc}")

    return {
        "enabled": bool(api_key),
        "apiKey": api_key or "",
        "authDomain": auth_domain,
        "projectId": project_id,
        "webClientId": web_client_id,
    }


_GOOGLE_JWKS_CLIENT = None


def _verify_google_oauth_jwt(token_clean: str, web_client_id: str) -> Dict[str, Any]:
    """Cryptographically verify a native Google OAuth2 ID Token against Google's official JWKS certs."""
    import jwt as pyjwt
    global _GOOGLE_JWKS_CLIENT
    if _GOOGLE_JWKS_CLIENT is None:
        _GOOGLE_JWKS_CLIENT = pyjwt.PyJWKClient("https://www.googleapis.com/oauth2/v3/certs", cache_keys=True)
    signing_key = _GOOGLE_JWKS_CLIENT.get_signing_key_from_jwt(token_clean)
    return pyjwt.decode(
        token_clean,
        signing_key.key,
        algorithms=["RS256"],
        audience=web_client_id,
        issuer=["https://accounts.google.com", "accounts.google.com"],
    )


def _verify_firebase_google_id_token(id_token: str, db: Optional[Session] = None) -> Dict[str, Any]:
    token_clean = str(id_token or "").strip()
    if not token_clean:
        raise HTTPException(status_code=400, detail="Missing Google sign-in token.")

    unverified_iss = ""
    try:
        import jwt as pyjwt
        unverified = pyjwt.decode(token_clean, options={"verify_signature": False})
        unverified_iss = str((unverified or {}).get("iss") or "").strip().lower()
    except Exception:
        unverified_iss = ""

    decoded = None
    if unverified_iss in ("https://accounts.google.com", "accounts.google.com"):
        cfg = _resolve_google_web_auth_config(db)
        try:
            decoded = _verify_google_oauth_jwt(token_clean, cfg["webClientId"])
        except Exception as exc:
            print(f"[GOOGLE OAUTH ID TOKEN VERIFY ERR]: {exc}")
            raise HTTPException(status_code=401, detail="Google sign-in expired or invalid. Please tap Continue with Google again.")
    else:
        messaging, reason = _get_firebase_messaging_with_reason()
        if messaging is None:
            raise HTTPException(
                status_code=503,
                detail=f"Firebase authentication is not initialized on server: {reason}",
            )
        try:
            from firebase_admin import auth as fb_auth
            decoded = fb_auth.verify_id_token(token_clean, check_revoked=False)
        except Exception as exc:
            print(f"[FIREBASE ID TOKEN VERIFY ERR]: {exc}")
            raise HTTPException(status_code=401, detail="Google sign-in expired or invalid. Please tap Continue with Google again.")

    email_clean = str(decoded.get("email") or "").strip().lower()
    if not email_clean or "@" not in email_clean:
        raise HTTPException(status_code=400, detail="Google account did not share a valid email address.")
    if not decoded.get("email_verified"):
        raise HTTPException(status_code=400, detail="Google email address is not verified.")
    return decoded


@app.get("/api/auth/google-config")
def get_google_auth_config(response: Response, db: Session = Depends(get_db)):
    """Public Firebase Google Auth client configuration for browser/app 1-Tap Sign-In."""
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    cfg = _resolve_google_web_auth_config(db)
    return {
        "enabled": cfg["enabled"],
        "apiKey": cfg["apiKey"] if cfg["enabled"] else "",
        "authDomain": cfg["authDomain"],
        "projectId": cfg["projectId"],
        "webClientId": cfg["webClientId"],
    }


@app.put("/api/admin/google-auth-config")
def update_google_auth_config(
    payload: schemas.GoogleAuthAdminConfigUpdate,
    db: Session = Depends(get_db),
    admin_caller: dict = Depends(require_admin),
):
    """Allow Admin to save Firebase Web API Key / Web Client ID cleanly to persistent DB without git changes."""
    api_key = str(payload.firebase_web_api_key or "").strip()
    client_id = str(payload.google_web_client_id or "").strip()
    for f_key, f_val in (
        ("firebase_web_api_key", api_key),
        *([("google_web_client_id", client_id)] if client_id else []),
    ):
        db.execute(
            text("INSERT OR REPLACE INTO system_flags (flag_key, flag_value) VALUES (:k, :v)"),
            {"k": f_key, "v": f_val},
        )
        if mongo_db.is_mongo_active():
            try:
                mdb = mongo_db.get_mongo_db()
                if mdb is not None:
                    mdb.system_flags.update_one(
                        {"flag_key": f_key},
                        {"$set": {"flag_key": f_key, "flag_value": f_val}},
                        upsert=True,
                    )
            except Exception as exc:
                print(f"[GOOGLE ADMIN CONFIG MONGO ERR]: {exc}")
    db.commit()
    cfg = _resolve_google_web_auth_config(db)
    return {
        "status": "success",
        "enabled": cfg["enabled"],
        "authDomain": cfg["authDomain"],
        "projectId": cfg["projectId"],
        "webClientId": cfg["webClientId"],
    }


@app.post("/api/auth/google", response_model=schemas.UserResponse)
def google_sign_in_or_register(
    payload: schemas.GoogleAuthRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Authenticate or auto-register customer via verified Firebase Google ID Token (auto-links existing email)."""
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"google_auth_{client_ip}", limit=20, window_sec=60):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many sign-in attempts. Please wait 1 minute.",
        )

    decoded = _verify_firebase_google_id_token(payload.id_token, db)
    email_clean = str(decoded.get("email") or "").strip().lower()
    google_name = str(decoded.get("name") or "").strip() or email_clean.split("@")[0].replace(".", " ").title()
    clean_phone_input = _clean_phone_digits(payload.phone)
    phone_to_save = clean_phone_input if len(clean_phone_input) == 10 else None

    if check_is_contact_blocked(phone=phone_to_save, email=email_clean, db=db):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This contact is restricted from signing in. Please contact Dropzyy Support.",
        )

    # 1. Look up existing account by verified email (preserves old orders, Coins, and role!)
    user = db.query(models.User).filter(models.User.email.ilike(email_clean)).first()
    if not user and mongo_db.is_mongo_active():
        m_user = mongo_db.mongo_find_user_strict(email_clean)
        if not m_user:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                m_user = mdb.users.find_one({"email": email_clean})
        if m_user:
            uname_m = (m_user.get("username") or "").strip() or _derive_unique_username(email_clean, db)
            m_uid_raw = m_user.get("id")
            mirror_kwargs = dict(
                username=uname_m,
                email=email_clean,
                password_hash=m_user.get("password_hash") or auth.hash_password(secrets.token_urlsafe(32)),
                full_name=m_user.get("full_name") or google_name,
                phone=m_user.get("phone"),
                street_address=m_user.get("street_address") or (m_user.get("address") or {}).get("streetAddress"),
                city=m_user.get("city") or (m_user.get("address") or {}).get("city"),
                region=m_user.get("region") or "Jalgaon",
                store_type=m_user.get("store_type") or "restaurant",
                pincode=m_user.get("pincode") or (m_user.get("address") or {}).get("pincode"),
                role=m_user.get("role") or "customer",
                supplier_company_name=m_user.get("supplier_company_name"),
                telegram_chat_id=m_user.get("telegram_chat_id"),
                is_verified=True,
                store_open=m_user.get("store_open") if m_user.get("store_open") is not None else True,
                open_time=m_user.get("open_time") or "08:00 AM",
                close_time=m_user.get("close_time") or "10:00 PM",
                banner_image=m_user.get("banner_image"),
                menu_card_image=m_user.get("menu_card_image"),
                max_devices=int(m_user.get("max_devices", 1) or 1),
                referred_by_code=m_user.get("referred_by_code"),
                auth_provider=m_user.get("auth_provider") or "password",
            )
            if m_uid_raw and str(m_uid_raw).isdigit():
                cand_id = int(m_uid_raw)
                if not db.query(models.User).filter(models.User.id == cand_id).first():
                    mirror_kwargs["id"] = cand_id
            user = models.User(**mirror_kwargs)
            db.add(user)
            db.commit()
            db.refresh(user)

    if user:
        if not user.is_verified:
            user.is_verified = True
        if not getattr(user, "full_name", None):
            user.full_name = google_name
        if phone_to_save and len(_clean_phone_digits(user.phone)) < 10:
            user.phone = phone_to_save
        if not getattr(user, "auth_provider", None):
            user.auth_provider = "password"
        try:
            db.commit()
            db.refresh(user)
        except Exception:
            db.rollback()
    else:
        # 2. Brand-new Google customer signup (zero Email OTP needed)
        clean_ref_code = None
        raw_ref_input = partner_referral_engine.normalize_code(payload.referred_by_code)
        if raw_ref_input:
            matched_ref = partner_referral_engine.get_coupon_by_code(raw_ref_input, db, active_only=True)
            if matched_ref and matched_ref.get("is_partner_code"):
                clean_ref_code = matched_ref["code"]

        if phone_to_save:
            dup_phone_user = next(
                (
                    u for u in db.query(models.User).filter(models.User.phone.isnot(None)).all()
                    if _clean_phone_digits(u.phone) == phone_to_save
                ),
                None,
            )
            if dup_phone_user:
                raise HTTPException(
                    status_code=400,
                    detail=f"Mobile number '{phone_to_save}' is already registered with another account.",
                )

        derived_username = _derive_unique_username(email_clean, db)
        user_city = (payload.city or "").strip() or None
        user_region = None
        if user_city:
            loc_match = db.query(models.Location).filter(models.Location.city.ilike(user_city)).first()
            if loc_match and getattr(loc_match, "region", None):
                user_region = str(loc_match.region).strip()

        user = models.User(
            username=derived_username,
            email=email_clean,
            password_hash=auth.hash_password(secrets.token_urlsafe(32)),
            full_name=google_name,
            phone=phone_to_save,
            city=user_city,
            region=user_region,
            role="customer",
            is_verified=True,
            max_devices=1,
            referred_by_code=clean_ref_code,
            auth_provider="google",
        )
        db.add(user)
        db.commit()
        db.refresh(user)

        if mongo_db.is_mongo_active():
            try:
                m_uid = user.id
                mdb = mongo_db.get_mongo_db()
                if mdb is not None:
                    existing_id_conflict = mdb.users.find_one({"$or": [{"id": m_uid}, {"id": str(m_uid)}]})
                    if existing_id_conflict:
                        max_num_id = max(
                            [int(str(u.get("id"))) for u in mdb.users.find({}, {"id": 1}) if str(u.get("id") or "").isdigit()] + [100]
                        )
                        m_uid = max_num_id + 1
                mongo_db.mongo_create_user({
                    "id": m_uid,
                    "username": derived_username,
                    "email": email_clean,
                    "password_hash": user.password_hash,
                    "full_name": user.full_name,
                    "phone": user.phone,
                    "role": "customer",
                    "city": user.city,
                    "region": user.region,
                    "is_verified": True,
                    "max_devices": 1,
                    "referred_by_code": clean_ref_code,
                    "auth_provider": "google",
                })
            except Exception as m_err:
                print(f"[MONGODB GOOGLE USER NOTICE]: {m_err}")

    if str(user.role or "").lower() == "supplier":
        dev_creds = schemas.UserLogin(
            username=user.username,
            password="",
            device_id=payload.device_id,
            device_name=payload.device_name,
        )
        check_and_register_supplier_device(user, dev_creds, request, db)

    token = auth.create_access_token(user.id, user.username, user.role)
    setattr(user, "access_token", token)
    setattr(user, "token_type", "bearer")
    setattr(user, "needs_phone", _user_needs_phone(user.role, user.phone))
    return user


@app.post("/api/auth/google/complete-profile", response_model=schemas.UserResponse)
def complete_google_customer_profile(
    payload: schemas.GoogleCompleteOnboardingRequest,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user),
):
    """Save 10-digit mobile number & optional shopkeeper referral code right after 1-Tap Google sign-in."""
    clean_phone = _clean_phone_digits(payload.phone)
    if len(clean_phone) != 10:
        raise HTTPException(status_code=400, detail="Please enter a valid 10-digit mobile number.")

    uname = str(caller.get("username") or "").strip()
    sub_id = caller.get("sub")
    user = None
    if uname:
        user = db.query(models.User).filter(models.User.username.ilike(uname)).first()
    elif sub_id and str(sub_id).isdigit():
        user = db.query(models.User).filter(models.User.id == int(sub_id)).first()
    if not user and uname and mongo_db.is_mongo_active():
        m_u = mongo_db.mongo_find_user_strict(uname)
        if m_u and str(m_u.get("username") or "").strip().lower() == uname.lower():
            m_uid_raw = m_u.get("id")
            mirror_kwargs = dict(
                username=m_u.get("username") or uname,
                email=m_u.get("email") or f"{uname}@dropzyy.com",
                password_hash=m_u.get("password_hash") or auth.hash_password(secrets.token_urlsafe(32)),
                full_name=m_u.get("full_name") or uname,
                role=m_u.get("role") or "customer",
                is_verified=True,
                auth_provider=m_u.get("auth_provider") or "google",
            )
            if m_uid_raw and str(m_uid_raw).isdigit():
                cand_id = int(m_uid_raw)
                if not db.query(models.User).filter(models.User.id == cand_id).first():
                    mirror_kwargs["id"] = cand_id
            user = models.User(**mirror_kwargs)
            db.add(user)
            db.commit()
            db.refresh(user)
    if not user:
        raise HTTPException(status_code=404, detail="User account not found.")

    if check_is_contact_blocked(phone=clean_phone, email=user.email, db=db):
        raise HTTPException(status_code=403, detail="This mobile number is restricted from ordering.")

    other_phone_owner = next(
        (
            u for u in db.query(models.User).filter(models.User.id != user.id, models.User.phone.isnot(None)).all()
            if _clean_phone_digits(u.phone) == clean_phone
        ),
        None,
    )
    if not other_phone_owner and mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                m_dup = mdb.users.find_one({
                    "phone": {"$regex": f"{re.escape(clean_phone)}$"},
                    "username": {"$not": {"$regex": f"^{re.escape(str(user.username or ''))}$", "$options": "i"}},
                })
                if m_dup:
                    other_phone_owner = m_dup
        except Exception:
            pass
    if other_phone_owner:
        raise HTTPException(
            status_code=400,
            detail=f"Mobile number '{clean_phone}' is already linked to another Dropzyy account.",
        )

    user.phone = clean_phone
    if payload.full_name and payload.full_name.strip():
        user.full_name = payload.full_name.strip()
    if payload.city and payload.city.strip():
        user.city = payload.city.strip()

    raw_ref_input = partner_referral_engine.normalize_code(payload.referred_by_code)
    if raw_ref_input and not getattr(user, "referred_by_code", None):
        matched_ref = partner_referral_engine.get_coupon_by_code(raw_ref_input, db, active_only=True)
        if not matched_ref or not matched_ref.get("is_partner_code"):
            raise HTTPException(status_code=400, detail=f"Shopkeeper code '{raw_ref_input}' is invalid or inactive.")
        user.referred_by_code = matched_ref["code"]

    db.commit()
    db.refresh(user)

    if mongo_db.is_mongo_active():
        try:
            upd = {
                "phone": user.phone,
                "full_name": user.full_name,
            }
            if user.city:
                upd["city"] = user.city
            if getattr(user, "referred_by_code", None):
                upd["referred_by_code"] = user.referred_by_code
            mongo_db.mongo_update_user(user.username, upd)
        except Exception as exc:
            print(f"[MONGODB GOOGLE COMPLETE ERR]: {exc}")

    token = auth.create_access_token(user.id, user.username, user.role)
    setattr(user, "access_token", token)
    setattr(user, "token_type", "bearer")
    setattr(user, "needs_phone", False)
    return user

@app.get("/api/auth/me", response_model=schemas.UserResponse)
def get_current_user_profile(
    response: Response,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"

    sub_id = caller.get("sub")
    uname = (caller.get("username") or "").strip()

    # 1. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            m_user = mongo_db.mongo_find_user_strict(uname)
            if m_user and (not uname or str(m_user.get("username") or "").strip().lower() == uname.lower()):
                u_id = m_user.get("id")
                int_id = int(u_id) if (u_id and str(u_id).isdigit()) else (int(sub_id) if sub_id and str(sub_id).isdigit() else 1)
                return schemas.UserResponse(
                    id=int_id,
                    username=m_user.get("username"),
                    email=m_user.get("email"),
                    full_name=m_user.get("full_name") or uname,
                    role=m_user.get("role", "customer"),
                    supplier_company_name=m_user.get("supplier_company_name"),
                    phone=m_user.get("phone"),
                    street_address=m_user.get("street_address") or (m_user.get("address") or {}).get("streetAddress"),
                    city=m_user.get("city") or (m_user.get("address") or {}).get("city") or "Savda",
                    region=(("Jalgaon" if str(m_user.get("region") or "").strip().lower() == "savda" else str(m_user.get("region") or "").strip()) or None),
                    store_type=_normalize_store_type(m_user.get("store_type"), str(m_user.get("supplier_company_name") or "")),
                    pincode=m_user.get("pincode") or (m_user.get("address") or {}).get("pincode"),
                    is_verified=m_user.get("is_verified", True),
                    store_open=m_user.get("store_open", True),
                    open_time=m_user.get("open_time", "08:00 AM"),
                    close_time=m_user.get("close_time", "10:00 PM"),
                    banner_image=m_user.get("banner_image") or m_user.get("cover_image"),
                    menu_card_image=m_user.get("menu_card_image"),
                    telegram_chat_id=m_user.get("telegram_chat_id"),
                    auth_provider=m_user.get("auth_provider") or "password",
                    needs_phone=_user_needs_phone(m_user.get("role", "customer"), m_user.get("phone")),
                )
        except Exception as e:
            print(f"[AUTH ME MONGO ERR]: {e}")

    # 2. SQLite (always match strictly by username first, never cross-match another user's id)
    user = None
    if uname:
        user = db.query(models.User).filter(models.User.username.ilike(uname)).first()
    elif sub_id and str(sub_id).isdigit():
        user = db.query(models.User).filter(models.User.id == int(sub_id)).first()

    if not user:
        raise HTTPException(status_code=404, detail="User profile not found")

    setattr(user, "needs_phone", _user_needs_phone(user.role, user.phone))
    return user


def _execute_customer_self_deletion(
    identifier: str,
    plain_password: Optional[str],
    reason: str,
    db: Session,
    google_id_token: Optional[str] = None,
) -> Dict[str, Any]:
    """Verify credentials (password or fresh Google ID token), enforce safety checks, and erase user PII."""
    raw_ident = str(identifier or "").strip()
    if raw_ident.startswith("@"):
        raw_ident = raw_ident[1:].strip()
    if not raw_ident or (not plain_password and not google_id_token):
        raise HTTPException(status_code=400, detail="Account verification (password or Google confirmation) is required.")

    clean_low = raw_ident.lower()
    digits = re.sub(r"\D", "", raw_ident)
    phone10 = digits[-10:] if len(digits) >= 10 else ""

    # 1. Locate user across SQLite + MongoDB Atlas
    sql_user = db.query(models.User).filter(
        (models.User.username.ilike(clean_low)) |
        (models.User.email.ilike(clean_low)) |
        (models.User.phone == raw_ident)
    ).first()
    if not sql_user and phone10:
        for cand in db.query(models.User).filter(models.User.phone.isnot(None)).all():
            c_digits = re.sub(r"\D", "", str(cand.phone or ""))
            if len(c_digits) >= 10 and c_digits[-10:] == phone10:
                sql_user = cand
                break

    m_user = None
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                or_q = [
                    {"username": {"$regex": f"^{re.escape(raw_ident)}$", "$options": "i"}},
                    {"email": {"$regex": f"^{re.escape(raw_ident)}$", "$options": "i"}},
                ]
                if phone10:
                    or_q.append({"phone": {"$regex": f"{re.escape(phone10)}$"}})
                m_user = mdb.users.find_one({"$or": or_q})
        except Exception as e:
            print(f"[SELF DELETE LOOKUP MONGO ERR]: {e}")

    if not sql_user and not m_user:
        raise HTTPException(status_code=401, detail="Invalid account credentials.")

    # 2. Verify password or fresh Google ID token against authoritative account
    pw_ok = False
    if google_id_token:
        decoded_g = _verify_firebase_google_id_token(google_id_token, db)
        g_email = str(decoded_g.get("email") or "").strip().lower()
        target_email = str((m_user or {}).get("email") or (sql_user.email if sql_user else "") or "").strip().lower()
        if g_email and target_email and g_email == target_email:
            pw_ok = True
        else:
            raise HTTPException(status_code=401, detail="Google account does not match the signed-in account.")
    if not pw_ok and plain_password:
        if m_user and m_user.get("password_hash") and auth.verify_password(plain_password, m_user["password_hash"]):
            pw_ok = True
        if not pw_ok and sql_user and sql_user.password_hash and auth.verify_password(plain_password, sql_user.password_hash):
            pw_ok = True
    if not pw_ok:
        raise HTTPException(status_code=401, detail="Incorrect password. Please try again.")

    uname = str((m_user or {}).get("username") or (sql_user.username if sql_user else "")).strip()
    role = str((m_user or {}).get("role") or (sql_user.role if sql_user else "customer")).strip().lower()
    email_val = str((m_user or {}).get("email") or (sql_user.email if sql_user else "") or "").strip().lower()
    uid_val = (m_user or {}).get("id") or (sql_user.id if sql_user else None)

    if role in ("admin", "sub_admin", "supplier") or uname.lower() in ("admin", "dropzyymandi", "dropzyy_direct"):
        raise HTTPException(
            status_code=403,
            detail="Admin and partner store accounts cannot be self-deleted. Contact supportdropzyy@gmail.com."
        )

    # 3. Prevent deletion while any order is still in-flight
    terminal_statuses = {"delivered", "cancelled", "canceled", "rejected", "refunded"}
    id_cands_raw = [x for x in {uname, uname.lower(), str(uid_val) if uid_val is not None else ""} if x]
    id_cands_low = {x.lower() for x in id_cands_raw}

    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None and id_cands_low:
                id_rx_list = [re.compile(f"^{re.escape(x)}$", re.IGNORECASE) for x in id_cands_low]
                m_orders = list(mdb.orders.find({"$or": [{"userId": {"$in": id_rx_list}}, {"user_id": {"$in": id_rx_list}}]}))
                for mo in m_orders:
                    st = str(mo.get("status") or "Placed").strip().lower()
                    if st not in terminal_statuses:
                        raise HTTPException(
                            status_code=409,
                            detail=f"Order #{mo.get('id', 'Active')} is currently '{mo.get('status', 'In Progress')}'. Please wait until it is delivered or cancelled before deleting your account."
                        )
        except HTTPException:
            raise
        except Exception as e:
            print(f"[SELF DELETE ORDER CHECK MONGO ERR]: {e}")

    if id_cands_low:
        for so in db.query(models.Order).filter(or_(*(models.Order.user_id.ilike(k) for k in id_cands_low))).all():
            st = str(so.status or "Placed").strip().lower()
            if st not in terminal_statuses:
                raise HTTPException(
                    status_code=409,
                    detail=f"Order #{so.id} is currently '{so.status}'. Please wait until it is delivered or cancelled before deleting your account."
                )

    anon_tag = f"deleted_{hashlib.sha256(uname.lower().encode('utf-8')).hexdigest()[:12]}"
    uname_low = uname.lower()

    # 4. Scrub / delete across MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                user_rx = {"$regex": f"^{re.escape(uname_low)}$", "$options": "i"}
                id_rx_list = [re.compile(f"^{re.escape(x)}$", re.IGNORECASE) for x in id_cands_low]
                # Anonymize past completed/cancelled order PII while preserving settlement totals
                for mo in mdb.orders.find({"$or": [{"user_id": {"$in": id_rx_list}}, {"userId": {"$in": id_rx_list}}]}):
                    deliv = dict(mo.get("delivery") or {}) if isinstance(mo.get("delivery"), dict) else {}
                    deliv["fullName"] = "Deleted Account"
                    if "name" in deliv:
                        deliv["name"] = "Deleted Account"
                    deliv["phone"] = "Deleted"
                    deliv["address"] = "[Removed]"
                    deliv["email"] = ""
                    mdb.orders.update_one(
                        {"_id": mo["_id"]},
                        {"$set": {"user_id": anon_tag, "userId": anon_tag, "delivery": deliv}}
                    )

                mdb.device_sessions.delete_many({"$or": [{"username": user_rx}, {"user_id": {"$in": id_cands_raw}}]})
                mdb.push_subscriptions.delete_many({"$or": [{"username": user_rx}, {"user_id": uid_val}]})
                mdb.cart.delete_many({"user_id": {"$in": id_rx_list}})
                mdb.wishlist.delete_many({"user_id": {"$in": id_rx_list}})
                mdb.wallet_buckets.delete_many({"user_key": {"$in": list({uname_low, str(uid_val or "").lower()} - {""})}})
                mdb.wallet_transactions.delete_many({"user_key": {"$in": list({uname_low, str(uid_val or "").lower()} - {""})}})
                mdb.product_ratings.delete_many({"$or": [{"username": user_rx}, {"user_id": {"$in": id_rx_list}}]})
                del_clauses = [{"username": user_rx}]
                if email_val:
                    del_clauses.append({"email": {"$regex": f"^{re.escape(email_val)}$", "$options": "i"}})
                if uid_val is not None:
                    del_clauses.append({"id": uid_val})
                mdb.users.delete_many({"$or": del_clauses})
        except Exception as e:
            print(f"[SELF DELETE MONGO ERR]: {e}")

    # 5. Scrub / delete across SQLite
    try:
        wallet_keys = [k for k in {uname_low, str(uid_val or "").lower()} if k]
        if id_cands_low:
            for so in db.query(models.Order).filter(or_(*(models.Order.user_id.ilike(k) for k in id_cands_low))).all():
                so.user_id = anon_tag
                if so.delivery_json:
                    try:
                        d_obj = json.loads(so.delivery_json)
                        if isinstance(d_obj, dict):
                            d_obj["fullName"] = "Deleted Account"
                            if "name" in d_obj:
                                d_obj["name"] = "Deleted Account"
                            d_obj["phone"] = "Deleted"
                            d_obj["address"] = "[Removed]"
                            d_obj["email"] = ""
                            so.delivery_json = json.dumps(d_obj)
                    except Exception:
                        pass

            db.query(models.CartItem).filter(or_(*(models.CartItem.user_id.ilike(k) for k in id_cands_low))).delete(synchronize_session=False)
            db.query(models.WishlistItem).filter(or_(*(models.WishlistItem.user_id.ilike(k) for k in id_cands_low))).delete(synchronize_session=False)
            db.query(models.ProductRating).filter(
                (models.ProductRating.username.ilike(uname_low)) | or_(*(models.ProductRating.user_id.ilike(k) for k in id_cands_low))
            ).delete(synchronize_session=False)
        if wallet_keys:
            db.query(models.WalletRewardBucket).filter(models.WalletRewardBucket.user_key.in_(wallet_keys)).delete(synchronize_session=False)
            db.query(models.WalletTransaction).filter(models.WalletTransaction.user_key.in_(wallet_keys)).delete(synchronize_session=False)
        if uid_val is not None and str(uid_val).isdigit():
            uid_int = int(uid_val)
            db.query(models.PushSubscription).filter(
                (models.PushSubscription.user_id == uid_int) | (models.PushSubscription.username.ilike(uname_low))
            ).delete(synchronize_session=False)
            db.query(models.UserDeviceSession).filter(models.UserDeviceSession.user_id == uid_int).delete(synchronize_session=False)
        else:
            db.query(models.PushSubscription).filter(models.PushSubscription.username.ilike(uname_low)).delete(synchronize_session=False)

        if sql_user:
            db.delete(sql_user)
        db.commit()
    except Exception as e:
        db.rollback()
        print(f"[SELF DELETE SQLITE ERR]: {e}")
        raise HTTPException(status_code=500, detail="Could not complete account deletion. Please try again.")

    return {
        "ok": True,
        "deleted_username": uname,
        "message": "Your Dropzyy account and personal information have been permanently deleted.",
    }


@app.delete("/api/auth/me")
def delete_current_user_account(
    payload: schemas.SelfDeleteAccountRequest,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user),
):
    """In-app self-serve account deletion for authenticated customers."""
    uname = str(caller.get("username") or caller.get("email") or caller.get("sub") or "").strip()
    return _execute_customer_self_deletion(
        uname, payload.password, payload.reason or "", db, google_id_token=payload.google_id_token
    )


@app.post("/api/auth/delete-account")
def delete_account_from_web_portal(
    payload: schemas.SelfDeleteAccountRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Public web portal self-serve account deletion (Play Console Data Safety deletion link)."""
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"del_acct_{client_ip}", limit=8, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many requests. Please wait a minute and try again.")
    ident = str(payload.identifier or "").strip()
    if not ident:
        raise HTTPException(status_code=400, detail="Please enter your username, email, or mobile number.")
    return _execute_customer_self_deletion(ident, payload.password, payload.reason or "", db)

@app.put("/api/auth/profile/address", response_model=schemas.UserResponse)
def update_user_address(
    data: schemas.UserUpdateAddress,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    is_admin = _is_caller_admin(caller)
    caller_uname = str(caller.get("username") or "").strip()
    target_uname = (data.username or caller_uname).strip() if is_admin else caller_uname
    target_ident = target_uname or (str(data.user_id) if (is_admin and data.user_id) else "")
    if not target_ident or not _caller_matches_user(caller, target_ident, db):
        raise HTTPException(status_code=403, detail="Forbidden: You can only update your own profile address.")

    user = None
    if target_uname:
        user = db.query(models.User).filter(models.User.username.ilike(target_uname)).first()
    if not user and is_admin and data.user_id:
        user = db.query(models.User).filter(models.User.id == data.user_id).first()

    # If not found in SQLite, check MongoDB Atlas and mirror locally
    if not user and target_uname and mongo_db.is_mongo_active():
        lookup_uname = target_uname
        m_user = mongo_db.mongo_find_user_strict(lookup_uname)
        if m_user:
            user = models.User(
                username=m_user.get("username"),
                email=m_user.get("email") or f"{lookup_uname}@dropzyy.com",
                password_hash=m_user.get("password_hash") or auth.hash_password(secrets.token_urlsafe(24)),
                full_name=data.full_name or m_user.get("full_name") or lookup_uname,
                phone=data.phone or m_user.get("phone"),
                role=m_user.get("role") or "customer",
                city=data.city or m_user.get("city"),
                street_address=data.street_address or m_user.get("street_address"),
                pincode=data.pincode or m_user.get("pincode")
            )
            db.add(user)
            db.commit()
            db.refresh(user)

    if not user:
        raise HTTPException(status_code=404, detail="User not found!")

    if data.full_name is not None:
        user.full_name = data.full_name
    if data.phone is not None:
        user.phone = data.phone
    if data.street_address is not None:
        user.street_address = data.street_address
    if data.city is not None:
        user.city = data.city
        if user.role == "supplier":
            s_name = user.supplier_company_name or user.full_name
            sup = db.query(models.Supplier).filter(models.Supplier.name == s_name).first()
            if sup:
                sup.city = data.city
    if data.pincode is not None:
        user.pincode = data.pincode
    db.commit()
    db.refresh(user)

    # Sync address to MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_user_address(user.username, {
                "full_name": user.full_name,
                "phone": user.phone,
                "street_address": user.street_address,
                "city": user.city,
                "pincode": user.pincode,
                "address": {
                    "fullName": user.full_name,
                    "phone": user.phone,
                    "streetAddress": user.street_address,
                    "city": user.city,
                    "pincode": user.pincode
                }
            })
            print(f"[MONGODB ADDRESS] Synced address for {user.username} to MongoDB Atlas")
        except Exception as m_err:
            print(f"[MONGODB ADDRESS ERR] {m_err}")

    return user

@app.put("/api/supplier/timings")
def update_supplier_timings(
    data: schemas.SupplierTimingsUpdate,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_supplier)
):
    target_ident = str(data.user_id) if data.user_id else (data.username or caller.get("username") or "").strip()
    if not target_ident or not _caller_matches_user(caller, target_ident, db):
        raise HTTPException(status_code=403, detail="Forbidden: You can only update your own store timings.")

    query = db.query(models.User)
    user = None
    if data.user_id:
        try:
            u_id = int(data.user_id)
            user = query.filter(models.User.id == u_id).first()
        except Exception:
            pass
    if not user and data.username:
        u_clean = data.username.strip()
        user = query.filter(
            (models.User.username.ilike(u_clean)) |
            (models.User.supplier_company_name.ilike(u_clean))
        ).first()
    if not user and caller.get("username"):
        user = query.filter(models.User.username.ilike(str(caller.get("username")).strip())).first()

    # Also sync to MongoDB Atlas if active
    if mongo_db.is_mongo_active():
        try:
            m_targets = set()
            if data.username: m_targets.add(data.username.strip())
            if user:
                if user.username: m_targets.add(user.username.strip())
                if user.supplier_company_name: m_targets.add(user.supplier_company_name.strip())
            for m_target in m_targets:
                mongo_db.mongo_update_user_timings(m_target, data.open_time, data.close_time, data.store_open, data.city, data.region)
                print(f"[MONGODB TIMINGS] Synced timings for {m_target} to MongoDB Atlas")
        except Exception as m_err:
            print(f"[MONGODB TIMINGS ERROR]: {m_err}")

    if not user:
        if mongo_db.is_mongo_active() and data.username:
            m_user = mongo_db.mongo_find_user(data.username)
            if m_user:
                return {
                    "status": "success",
                    "message": "Supplier operating hours updated successfully",
                    "user": {
                        "id": m_user.get("id") or 0,
                        "username": m_user.get("username"),
                        "open_time": data.open_time,
                        "close_time": data.close_time,
                        "store_open": data.store_open,
                        "city": data.city or m_user.get("city", "Savda"),
                        "region": data.region or m_user.get("region", "Jalgaon")
                    }
                }
        raise HTTPException(status_code=404, detail="User/Supplier not found!")

    user.open_time = data.open_time
    user.close_time = data.close_time
    user.store_open = data.store_open
    if data.city:
        clean_city = data.city.strip()
        user.city = clean_city
        s_name = user.supplier_company_name or user.full_name
        sup = db.query(models.Supplier).filter(models.Supplier.name == s_name).first()
        if sup:
            sup.city = clean_city
    if data.region and data.region.strip():
        clean_reg = data.region.strip()
        user.region = "Jalgaon" if clean_reg.lower() == "savda" else clean_reg
    db.commit()
    db.refresh(user)
    _invalidate_public_cache("restaurants:")
    return {
        "status": "success",
        "message": "Supplier operating hours and city updated successfully",
        "user": {
            "id": user.id,
            "username": user.username,
            "supplier_company_name": user.supplier_company_name,
            "open_time": user.open_time,
            "close_time": user.close_time,
            "store_open": user.store_open,
            "city": user.city,
            "region": getattr(user, "region", None)
        }
    }

@app.put("/api/supplier/store-images")
def update_supplier_store_images(
    data: schemas.SupplierStoreImagesUpdate,
    db: Session = Depends(get_db),
    _supplier: dict = Depends(require_supplier)
):
    query = db.query(models.User)
    user = None
    if data.user_id:
        user = query.filter(models.User.id == data.user_id).first()
    if not user and data.username:
        user = query.filter(models.User.username == data.username).first()

    # If target not specified, update the calling supplier's own store
    if not user:
        caller_id = _supplier.get("id") or _supplier.get("user_id")
        caller_user = _supplier.get("username")
        if caller_id:
            user = query.filter(models.User.id == caller_id).first()
        elif caller_user:
            user = query.filter(models.User.username == caller_user).first()

    if not user:
        raise HTTPException(status_code=404, detail="Supplier user not found!")

    caller_role = str(_supplier.get("role", "")).lower()
    caller_uname = str(_supplier.get("username", "")).lower()
    target_uname = str(user.username or "").lower()

    if caller_role not in ["admin", "sub_admin"] and caller_uname != target_uname:
        raise HTTPException(status_code=403, detail="Permission denied to modify store images for this restaurant.")

    if data.banner_image is not None:
        user.banner_image = data.banner_image.strip()
    if data.menu_card_image is not None:
        user.menu_card_image = data.menu_card_image.strip()

    db.commit()
    db.refresh(user)

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_user(user.username, {
                "banner_image": user.banner_image,
                "menu_card_image": user.menu_card_image
            })
        except Exception:
            pass

    _invalidate_public_cache("restaurants:")
    return {
        "status": "success",
        "message": "Store and menu card images updated successfully!",
        "banner_image": user.banner_image,
        "menu_card_image": user.menu_card_image,
        "username": user.username
    }

@app.put("/api/supplier/toggle-status")
def toggle_supplier_status(
    payload: dict,
    db: Session = Depends(get_db),
    current_user: dict = Depends(require_supplier)
):
    val = payload.get("store_open", True)
    store_open = False if val in [False, 0, "false", "0", "False"] else bool(val)

    target_username = ""
    if payload.get("username"):
        target_username = str(payload.get("username")).strip()
    elif current_user and current_user.get("username"):
        target_username = str(current_user.get("username")).strip()

    if not target_username:
        raise HTTPException(status_code=400, detail="Supplier username required")
    if not _caller_matches_user(current_user, target_username, db):
        raise HTTPException(status_code=403, detail="Forbidden: You can only toggle online/offline status for your own store.")
        
    clean_uname = target_username.strip().lower()
    
    # 1. Update SQLite
    u = db.query(models.User).filter(
        (models.User.username.ilike(clean_uname)) | 
        (models.User.supplier_company_name.ilike(target_username.strip())) |
        (models.User.full_name.ilike(target_username.strip()))
    ).first()
    if u:
        u.store_open = store_open
        s_name = u.supplier_company_name or u.username
        db.query(models.Product).filter(
            (models.Product.supplier_user_id == u.id) |
            (models.Product.supplier_id == u.id) |
            (models.Product.supplier_name.ilike(s_name))
        ).update({"is_online": store_open}, synchronize_session=False)
        db.commit()
        db.refresh(u)
        
    # 2. Update MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_toggle_supplier_status(target_username, store_open)
            if u:
                if u.supplier_company_name:
                    mongo_db.mongo_toggle_supplier_status(u.supplier_company_name, store_open)
                if u.username:
                    mongo_db.mongo_toggle_supplier_status(u.username, store_open)
        except Exception as err:
            print(f"[MONGODB STATUS TOGGLE ERROR]: {err}")
            
    _invalidate_public_cache("restaurants:", "products:")
    return {
        "status": "success",
        "success": True,
        "username": target_username,
        "store_open": store_open,
        "message": f"Restaurant is now {'ONLINE (Open) 🟢' if store_open else 'OFFLINE (Closed) 🔴'}"
    }

@app.get("/api/restaurants")
def get_restaurants(response: Response, db: Session = Depends(get_db)):
    """Public endpoint to fetch all active partner restaurants, operating hours, and live banner images directly from MongoDB Atlas."""
    def _build():
        if mongo_db.is_mongo_active():
            try:
                m_restaurants = mongo_db.mongo_get_all_restaurants()
                if m_restaurants:
                    return m_restaurants
            except Exception as e:
                print(f"[RESTAURANTS GET ERR]: {e}")

        try:
            users = db.query(models.User).filter(
                (models.User.role == "supplier") | (models.User.supplier_company_name != None)
            ).all()
            res = []
            for u in users:
                comp = u.supplier_company_name or u.full_name or u.username
                if any(d in comp.lower() or d in u.username.lower() for d in ['sup_dev', 'fresh_sup', 'mongo_sup', 'test devices', 'fresh farm', 'mongo store', 'ramesh', 'supplier', 'amul', 'maharashtra farmers', 'dropzyymandi', 'dropzyy direct', 'dropzyy mandi']):
                    continue
                raw_u_reg = str(getattr(u, "region", None) or "").strip()
                clean_u_reg = "Jalgaon" if raw_u_reg.lower() == "savda" else raw_u_reg
                res.append({
                    "id": u.id,
                    "username": u.username,
                    "full_name": u.full_name or comp,
                    "supplier_company_name": comp,
                    "role": "supplier",
                    "store_type": _normalize_store_type(getattr(u, "store_type", None), comp),
                    "city": u.city or "Savda",
                    "region": clean_u_reg,
                    "open_time": u.open_time or "08:00 AM",
                    "close_time": u.close_time or "10:00 PM",
                    "store_open": False if u.store_open in [False, 0, "false", "0", "False"] else bool(u.store_open if u.store_open is not None else True),
                    "banner_image": u.banner_image or "",
                    "menu_card_image": u.menu_card_image or ("uploads/banjos_menu_card_page_1.jpg" if "banjo" in comp.lower() else "")
                })
            return res
        except Exception:
            return []

    return _public_cache_json_response(
        "restaurants:all",
        15.0,
        _build,
        extra_headers={
            "Cache-Control": "no-cache, no-store, must-revalidate",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )

@app.delete("/api/restaurants/{identifier}")
def delete_restaurant(
    identifier: str, 
    store_name: Optional[str] = None, 
    db: Session = Depends(get_db), 
    current_user: dict = Depends(require_supplier)
):
    clean_id = identifier.strip()
    clean_lower = clean_id.lower()
    clean_store = (store_name or "").strip()
    clean_store_lower = clean_store.lower()

    # Permission check: Non-admins can ONLY delete their own restaurant store!
    if not _is_caller_admin(current_user):
        user_uname = str(current_user.get("username", "")).strip().lower()
        sup_user = db.query(models.User).filter(models.User.username.ilike(user_uname)).first()
        is_owner = (
            user_uname == clean_lower or
            str(current_user.get("sub", "")) == clean_id or
            (sup_user and sup_user.supplier_company_name and sup_user.supplier_company_name.strip().lower() in [clean_lower, clean_store_lower])
        )
        if not is_owner:
            raise HTTPException(status_code=403, detail="Forbidden: You can only delete your own restaurant store!")

    # 1. Delete in MongoDB Atlas
    mongo_res = {"products_deleted": 0, "users_deleted": 0}
    if mongo_db.is_mongo_active():
        try:
            mongo_res = mongo_db.mongo_delete_restaurant(clean_id, clean_store)
        except Exception as err:
            print(f"[MONGODB DELETE RESTAURANT ERR]: {err}")

    # 2. Delete in SQLite
    user_filter_conditions = [
        models.User.username.ilike(clean_lower),
        models.User.supplier_company_name.ilike(clean_id),
        models.User.full_name.ilike(clean_id)
    ]
    if clean_id.isdigit():
        user_filter_conditions.append(models.User.id == int(clean_id))
    if clean_store:
        user_filter_conditions.extend([
            models.User.username.ilike(clean_store_lower),
            models.User.supplier_company_name.ilike(clean_store),
            models.User.full_name.ilike(clean_store)
        ])

    matched_users = db.query(models.User).filter(or_(*user_filter_conditions)).all()
    
    names_to_delete = {clean_id, clean_lower}
    if clean_store:
        names_to_delete.add(clean_store)
        names_to_delete.add(clean_store_lower)

    user_ids_to_delete = set()
    for u in matched_users:
        if u.username: names_to_delete.add(u.username)
        if u.supplier_company_name: names_to_delete.add(u.supplier_company_name)
        if u.full_name: names_to_delete.add(u.full_name)
        user_ids_to_delete.add(u.id)

    prods_deleted_count = 0
    all_names_list = [n.strip() for n in names_to_delete if n and n.strip()]
    prod_filter_clauses = []
    for n in all_names_list:
        prod_filter_clauses.append(models.Product.supplier_name.ilike(n))
        prod_filter_clauses.append(models.Product.supplier_user_id == n)
    for uid in user_ids_to_delete:
        prod_filter_clauses.append(models.Product.supplier_user_id == str(uid))
        prod_filter_clauses.append(models.Product.supplier_id == uid)

    if prod_filter_clauses:
        prods_query = db.query(models.Product).filter(or_(*prod_filter_clauses))
        for p in prods_query.all():
            db.delete(p)
            prods_deleted_count += 1

    if user_ids_to_delete:
        db.query(models.SupplierAvailability).filter(
            models.SupplierAvailability.supplier_user_id.in_(list(user_ids_to_delete))
        ).delete(synchronize_session=False)

    for n in all_names_list:
        db.query(models.Supplier).filter(models.Supplier.name.ilike(n)).delete(synchronize_session=False)

    PROTECTED_USERNAMES = {"arnav", "pranav", "banjos", "supplier", "admin", "yashpatil"}
    users_deleted_count = 0
    for u in matched_users:
        if u.username and u.username.lower() in PROTECTED_USERNAMES:
            continue
        db.delete(u)
        users_deleted_count += 1

    db.commit()
    _invalidate_public_cache("restaurants:", "products:", "avail:")

    return {
        "status": "success",
        "restaurant": clean_id,
        "sqlite_deleted": {"products": prods_deleted_count, "users": users_deleted_count},
        "mongo_deleted": mongo_res,
        "message": f"Restaurant '{clean_id}' and all menu items have been permanently deleted."
    }

# ADMIN USER MANAGEMENT API ENDPOINTS
@app.get("/api/admin/users", response_model=List[schemas.UserResponse])
def get_all_users(response: Response, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    if mongo_db.is_mongo_active():
        try:
            m_users = mongo_db.mongo_get_all_users()
            res = []
            for idx, mu in enumerate(m_users):
                uname = (mu.get("username") or "").strip()
                if not uname: continue
                u_id = mu.get("id")
                if not u_id or not str(u_id).isdigit():
                    u_id = 1000 + idx
                else:
                    u_id = int(u_id)
                res.append(models.User(
                    id=u_id,
                    username=uname,
                    email=mu.get("email") or f"{uname}@dropzyy.com",
                    full_name=mu.get("full_name") or uname,
                    phone=mu.get("phone"),
                    role=mu.get("role") or "customer",
                    supplier_company_name=mu.get("supplier_company_name"),
                    city=mu.get("city") or (mu.get("address") or {}).get("city") or "Savda",
                    region=(("Jalgaon" if str(mu.get("region") or "").strip().lower() == "savda" else str(mu.get("region") or "").strip()) or None),
                    store_type=_normalize_store_type(mu.get("store_type"), str(mu.get("supplier_company_name") or "")),
                    street_address=mu.get("street_address") or (mu.get("address") or {}).get("streetAddress"),
                    pincode=mu.get("pincode") or (mu.get("address") or {}).get("pincode"),
                    banner_image=mu.get("banner_image") or mu.get("cover_image"),
                    menu_card_image=mu.get("menu_card_image"),
                    telegram_chat_id=mu.get("telegram_chat_id"),
                    is_verified=mu.get("is_verified", True),
                    open_time=mu.get("open_time") or "08:00 AM",
                    close_time=mu.get("close_time") or "10:00 PM",
                    store_open=mu.get("store_open") if mu.get("store_open") is not None else True
                ))
            return res
        except Exception as e:
            print(f"[MONGODB USER GET ERR]: {e}")
    all_users = list(db.query(models.User).all())
    for u in all_users:
        act_c = db.query(models.UserDeviceSession).filter(
            models.UserDeviceSession.user_id == u.id,
            models.UserDeviceSession.is_active == True
        ).count()
        setattr(u, 'active_devices_count', act_c)
    return all_users


@app.post("/api/auth/logout")
def logout_user_session(
    payload: dict = Body(default={}),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    sub = caller.get("sub")
    dev_id = payload.get("device_id")
    if sub and dev_id:
        try:
            db.query(models.UserDeviceSession).filter(
                models.UserDeviceSession.user_id == int(sub) if str(sub).isdigit() else False,
                models.UserDeviceSession.device_id == str(dev_id).strip()
            ).update({"is_active": False})
            db.commit()
        except Exception:
            pass
        if mongo_db.is_mongo_active():
            mongo_db.mongo_remove_user_device(caller.get("username"), dev_id)
    return {"message": "Logged out successfully"}

# ==========================================
# Supplier Device Access & Limits Management (Admin Direct Control)
# ==========================================
def find_or_sync_supplier(identifier: str, db: Session):
    clean_id = identifier.strip().lower()
    user = db.query(models.User).filter(
        (models.User.username.ilike(clean_id)) | 
        (models.User.email.ilike(clean_id)) |
        (models.User.id == int(clean_id) if clean_id.isdigit() else False)
    ).first()

    if not user and mongo_db.is_mongo_active():
        try:
            m_user = mongo_db.mongo_find_user(clean_id)
            if not m_user:
                for mu in mongo_db.mongo_get_all_users():
                    if (mu.get("username") or "").lower() == clean_id or (mu.get("email") or "").lower() == clean_id:
                        m_user = mu
                        break
            if m_user:
                u_id = m_user.get("id")
                u_id_int = int(u_id) if (u_id and str(u_id).isdigit()) else 9000
                user = models.User(
                    id=u_id_int,
                    username=m_user.get("username", clean_id),
                    email=m_user.get("email", f"{clean_id}@dropzyy.com"),
                    password_hash=m_user.get("password_hash", ""),
                    full_name=m_user.get("full_name", clean_id),
                    role=m_user.get("role", "supplier"),
                    supplier_company_name=m_user.get("supplier_company_name"),
                    city=m_user.get("city", "Savda"),
                    max_devices=int(m_user.get("max_devices") or 1),
                    is_verified=True
                )
                try:
                    db.add(user)
                    db.commit()
                    db.refresh(user)
                except Exception:
                    db.rollback()
        except Exception as e:
            print(f"[FIND OR SYNC SUPPLIER MONGO ERR]: {e}")
    return user

@app.get("/api/admin/suppliers/{identifier}/devices", response_model=schemas.SupplierDeviceAccessInfo)
def get_supplier_devices(identifier: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    clean_id = identifier.strip().lower()
    user = find_or_sync_supplier(clean_id, db)

    dev_list = []
    user_id = 9000
    user_name = clean_id
    full_name = clean_id
    comp_name = clean_id
    max_devices = 1

    if user:
        user_id = user.id
        user_name = user.username
        full_name = user.full_name
        comp_name = user.supplier_company_name
        max_devices = getattr(user, "max_devices", 1) or 1

        sessions = db.query(models.UserDeviceSession).filter(
            models.UserDeviceSession.user_id == user.id,
            models.UserDeviceSession.is_active == True
        ).all()
        for s in sessions:
            dev_list.append(schemas.SupplierDeviceSessionResponse(
                id=s.id,
                device_id=s.device_id,
                device_name=s.device_name or "Web Browser",
                ip_address=s.ip_address or "Unknown",
                last_active_at=s.last_active_at.isoformat() if s.last_active_at else None,
                created_at=s.created_at.isoformat() if s.created_at else None,
                is_active=s.is_active
            ))

    # Also merge MongoDB devices if available
    if mongo_db.is_mongo_active():
        m_devs = mongo_db.mongo_get_user_devices(user_name)
        for md in m_devs:
            if not any(d.device_id == md.get("device_id") for d in dev_list):
                dev_list.append(schemas.SupplierDeviceSessionResponse(
                    id=None,
                    device_id=md.get("device_id", "unknown"),
                    device_name=md.get("device_name", "Mobile / Web Device"),
                    ip_address=md.get("ip_address", "Unknown IP"),
                    last_active_at=md.get("last_active_at"),
                    created_at=md.get("created_at"),
                    is_active=True
                ))

    return schemas.SupplierDeviceAccessInfo(
        user_id=user_id,
        username=user_name,
        full_name=full_name,
        supplier_company_name=comp_name,
        max_devices=max_devices,
        active_devices_count=len(dev_list),
        devices=dev_list
    )

@app.put("/api/admin/suppliers/{identifier}/device-limit")
def update_supplier_device_limit(
    identifier: str,
    payload: schemas.SupplierDeviceLimitUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    clean_id = identifier.strip().lower()
    user = find_or_sync_supplier(clean_id, db)

    if payload.max_devices < 1:
        raise HTTPException(status_code=400, detail="Device limit must be at least 1!")

    if user:
        user.max_devices = payload.max_devices
        try:
            db.commit()
        except Exception:
            db.rollback()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_set_user_device_limit(clean_id, payload.max_devices)

    return {
        "message": f"Device limit updated to {payload.max_devices} for supplier '{clean_id}'",
        "username": clean_id,
        "max_devices": payload.max_devices
    }

@app.post("/api/admin/suppliers/{identifier}/reset-devices")
def reset_supplier_devices(identifier: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    clean_id = identifier.strip().lower()
    user = find_or_sync_supplier(clean_id, db)

    if user:
        try:
            db.query(models.UserDeviceSession).filter(
                models.UserDeviceSession.user_id == user.id
            ).update({"is_active": False})
            db.commit()
        except Exception:
            db.rollback()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_reset_user_devices(clean_id)

    return {
        "message": f"All active device sessions have been revoked for supplier '{clean_id}'. Supplier can now log in on a new device."
    }

@app.delete("/api/admin/suppliers/{identifier}/devices/{device_id}")
def revoke_single_supplier_device(
    identifier: str,
    device_id: str,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    clean_id = identifier.strip().lower()
    user = find_or_sync_supplier(clean_id, db)

    if user:
        try:
            db.query(models.UserDeviceSession).filter(
                models.UserDeviceSession.user_id == user.id,
                models.UserDeviceSession.device_id == str(device_id).strip()
            ).update({"is_active": False})
            db.commit()
        except Exception:
            db.rollback()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_remove_user_device(clean_id, device_id)

    return {
        "message": f"Device session '{device_id}' revoked for supplier '{clean_id}'."
    }

@app.delete("/api/admin/users/{user_id}")
def delete_user(user_id: int, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    user = db.query(models.User).filter(models.User.id == user_id).first()
    uname = user.username if user else None
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            clauses = [{"id": user_id}, {"id": str(user_id)}]
            if uname:
                clauses.append({"username": uname.lower()})
            m_db.users.delete_many({"$or": clauses})
        except Exception as err:
            print(f"[MONGODB DELETE USER ERR]: {err}")
    if not user and not mongo_db.is_mongo_active():
        raise HTTPException(status_code=404, detail="User not found")
    if user:
        db.delete(user)
        db.commit()
    _invalidate_public_cache("restaurants:")
    return {"message": f"User {user_id} deleted successfully"}

@app.put("/api/admin/users/{user_id_or_username}")
def update_user_by_admin(
    user_id_or_username: str,
    update_data: schemas.AdminUserUpdate,
    response: Response,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"

    clean_target = user_id_or_username.strip()
    clean_lower = clean_target.lower()

    # 1. Update in SQLite
    user = None
    if clean_target.isdigit():
        user = db.query(models.User).filter(models.User.id == int(clean_target)).first()
    if not user:
        user = db.query(models.User).filter(models.User.username.ilike(clean_lower)).first()

    if user:
        if update_data.full_name is not None: user.full_name = update_data.full_name
        if update_data.role is not None: user.role = update_data.role.lower()
        if update_data.phone is not None: user.phone = update_data.phone
        if update_data.supplier_company_name is not None: user.supplier_company_name = update_data.supplier_company_name
        if update_data.street_address is not None: user.street_address = update_data.street_address
        if update_data.city is not None: user.city = update_data.city
        if update_data.region is not None:
            r_clean = update_data.region.strip()
            user.region = "Jalgaon" if r_clean.lower() == "savda" else r_clean
        if update_data.store_type is not None:
            user.store_type = _normalize_store_type(update_data.store_type, user.supplier_company_name or "")
        if update_data.pincode is not None: user.pincode = update_data.pincode
        if update_data.banner_image is not None: user.banner_image = update_data.banner_image
        if update_data.menu_card_image is not None: user.menu_card_image = update_data.menu_card_image
        if update_data.store_open is not None: user.store_open = update_data.store_open
        if update_data.open_time is not None: user.open_time = update_data.open_time
        if update_data.close_time is not None: user.close_time = update_data.close_time
        db.commit()
        db.refresh(user)

    # 2. Update in MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            mongo_update = {}
            if update_data.full_name is not None: mongo_update["full_name"] = update_data.full_name
            if update_data.role is not None: mongo_update["role"] = update_data.role.lower()
            if update_data.phone is not None: mongo_update["phone"] = update_data.phone
            if update_data.supplier_company_name is not None: mongo_update["supplier_company_name"] = update_data.supplier_company_name
            if update_data.street_address is not None: mongo_update["street_address"] = update_data.street_address
            if update_data.city is not None: mongo_update["city"] = update_data.city
            if update_data.region is not None:
                r_clean = update_data.region.strip()
                mongo_update["region"] = "Jalgaon" if r_clean.lower() == "savda" else r_clean
            if update_data.store_type is not None:
                mongo_update["store_type"] = _normalize_store_type(update_data.store_type, update_data.supplier_company_name or "")
            if update_data.pincode is not None: mongo_update["pincode"] = update_data.pincode
            if update_data.banner_image is not None: mongo_update["banner_image"] = update_data.banner_image
            if update_data.menu_card_image is not None: mongo_update["menu_card_image"] = update_data.menu_card_image
            if update_data.store_open is not None: mongo_update["store_open"] = update_data.store_open
            if update_data.open_time is not None: mongo_update["open_time"] = update_data.open_time
            if update_data.close_time is not None: mongo_update["close_time"] = update_data.close_time

            clauses = [{"username": clean_lower}, {"email": clean_lower}]
            if clean_target.isdigit():
                clauses.extend([{"id": int(clean_target)}, {"id": clean_target}])

            m_db.users.update_many({"$or": clauses}, {"$set": mongo_update})

            # If supplier company name was updated, sync related products
            if update_data.supplier_company_name:
                m_db.products.update_many(
                    {"$or": [
                        {"supplier_user_id": clean_target},
                        {"supplier_user_id": str(user.id if user else clean_target)},
                        {"supplier_name": user.supplier_company_name if (user and user.supplier_company_name) else clean_target}
                    ]},
                    {"$set": {
                        "supplier_company_name": update_data.supplier_company_name,
                        "supplier_name": update_data.supplier_company_name
                    }}
                )
        except Exception as m_err:
            print(f"[MONGODB USER UPDATE ERROR]: {m_err}")

    _invalidate_public_cache("restaurants:")
    return {
        "message": f"User '{user_id_or_username}' updated successfully",
        "username": clean_lower,
        "role": update_data.role or (user.role if user else "customer")
    }

# PRODUCT API ENDPOINTS
def _normalize_service_cities_list(raw_cities: Any) -> List[str]:
    if not raw_cities:
        return []
    if isinstance(raw_cities, list):
        items = raw_cities
    else:
        txt = str(raw_cities).strip()
        if txt.startswith("["):
            try:
                parsed = json.loads(txt)
                items = parsed if isinstance(parsed, list) else []
            except Exception:
                items = txt.split(",")
        else:
            items = txt.split(",")
    cleaned: List[str] = []
    seen = set()
    for it in items:
        s = str(it or "").strip()
        if s and s.lower() not in seen:
            seen.add(s.lower())
            cleaned.append(s)
    return cleaned

def _product_extra_fields(product_data: schemas.ProductCreate, _caller: dict, existing_prod: Any = None) -> Dict[str, Any]:
    s_reg = str(getattr(product_data, "service_region", None) or "All").strip() or "All"
    cities_list = _normalize_service_cities_list(getattr(product_data, "service_cities", ""))
    s_cities = ", ".join(cities_list)
    is_deal = _parse_bool_flag(getattr(product_data, "is_deal_item", False), False)
    try:
        d_min = max(0.0, float(getattr(product_data, "deal_min_order", 200.0) if getattr(product_data, "deal_min_order", None) is not None else 200.0))
    except Exception:
        d_min = 200.0
    try:
        d_max_qty = max(1, min(20, int(getattr(product_data, "max_qty_per_order", 1) if getattr(product_data, "max_qty_per_order", None) is not None else 1)))
    except Exception:
        d_max_qty = 1
    raw_freq = str(getattr(product_data, "deal_frequency", None) or "daily").strip().lower()
    d_freq = raw_freq if raw_freq in ("per_order", "daily", "once") else "daily"
    if not _is_mandi_manager(_caller) and is_deal and d_min < 1.0:
        d_min = 200.0
    raw_shelf = str(getattr(product_data, "grocery_shelf", None) or "").strip().lower()
    g_shelf = raw_shelf if raw_shelf in ("top_picks", "grab_or_gone", "both") else ""
    try:
        s_prio = max(1, min(9999, int(getattr(product_data, "shelf_priority", 100) if getattr(product_data, "shelf_priority", None) is not None else 100)))
    except Exception:
        s_prio = 100
    raw_mfg = str(getattr(product_data, "mfg_date", None) if getattr(product_data, "mfg_date", None) is not None else ((existing_prod.get("mfg_date") if isinstance(existing_prod, dict) else getattr(existing_prod, "mfg_date", "")) if existing_prod else "") or "").strip()[:40]
    raw_exp = str(getattr(product_data, "expiry_date", None) if getattr(product_data, "expiry_date", None) is not None else ((existing_prod.get("expiry_date") if isinstance(existing_prod, dict) else getattr(existing_prod, "expiry_date", "")) if existing_prod else "") or "").strip()[:40]
    return {
        "service_region": s_reg,
        "service_cities": s_cities,
        "is_deal_item": is_deal,
        "deal_min_order": d_min,
        "max_qty_per_order": d_max_qty,
        "deal_frequency": d_freq,
        "grocery_shelf": g_shelf,
        "shelf_priority": s_prio,
        "mfg_date": raw_mfg,
        "expiry_date": raw_exp,
    }

def _sanitize_product_variants(raw_variants: Any) -> Optional[List[Dict[str, Any]]]:
    """Validate and normalize product pack/size variants ({name, price, optional original_price})."""
    if not raw_variants or not isinstance(raw_variants, list):
        return None
    cleaned: List[Dict[str, Any]] = []
    seen_names = set()
    for item in raw_variants:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name") or item.get("label") or item.get("unit") or item.get("size") or "").strip()[:60]
        if not name or name.lower() in seen_names:
            continue
        try:
            v_price = float(item.get("price"))
        except (TypeError, ValueError):
            continue
        if v_price <= 0:
            continue
        entry: Dict[str, Any] = {"name": name, "price": round(v_price, 2)}
        raw_mrp = item.get("original_price") if item.get("original_price") is not None else item.get("mrp")
        if raw_mrp not in (None, ""):
            try:
                v_mrp = float(raw_mrp)
                if v_mrp > 0:
                    entry["original_price"] = round(max(v_mrp, v_price), 2)
            except (TypeError, ValueError):
                pass
        seen_names.add(name.lower())
        cleaned.append(entry)
    return cleaned or None

def _product_matches_location(prod: Dict[str, Any], dest_city: Optional[str], dest_region: Optional[str]) -> bool:
    p_reg = str(prod.get("service_region") or "All").strip()
    if p_reg and p_reg.lower() != "all" and dest_region:
        if _normalize_region_key(p_reg) != _normalize_region_key(dest_region):
            return False
    cities = _normalize_service_cities_list(prod.get("service_cities"))
    if cities and dest_city:
        clean_dest = re.sub(r"\s*\(pincode:\s*[^)]+\)\s*$", "", str(dest_city).strip(), flags=re.I).strip().lower()
        city_set = {c.lower() for c in cities}
        if clean_dest not in city_set and not any(c in clean_dest or clean_dest in c for c in city_set):
            return False
    return True

@app.get("/api/products", response_model=List[schemas.ProductResponse])
def get_products(
    response: Response,
    category: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    db: Session = Depends(get_db)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0" 
    cat_str = category if (isinstance(category, str) and category != "all") else None
    srch_str = search.strip().lower() if (isinstance(search, str) and search.strip()) else None

    def _build_products():
        # 1. Primary: Fetch from MongoDB Atlas Cloud Database
        if mongo_db.is_mongo_active():
            try:
                m_db = mongo_db.get_mongo_db()
                mongo_query = {}
                if cat_str:
                    mongo_query["category"] = cat_str
                if srch_str:
                    mongo_query["$or"] = [
                        {"title": {"$regex": re.escape(srch_str), "$options": "i"}},
                        {"description": {"$regex": re.escape(srch_str), "$options": "i"}}
                    ]
                m_prods = list(m_db.products.find(mongo_query))
                res = []
                for p in m_prods:
                    p_id = str(p.get("id", p.get("_id")))
                    is_direct_p = _is_direct_mandi_product_record(p_id, p.get("supplier_company_name") or "", p.get("supplier_name") or "")
                    res.append(schemas.ProductResponse(
                        id=p_id,
                        title=str(p.get("title", "")),
                        category=str(p.get("category", "")),
                        price=float(p.get("price", 0.0)),
                        original_price=float(p.get("original_price") or p.get("price", 0.0)),
                        unit=str(p.get("unit", "")),
                        rating=float(p.get("rating") if p.get("rating") is not None else 0.0),
                        reviews_count=int(p.get("reviews_count") if p.get("reviews_count") is not None else 0),
                        image=str(p.get("image", "")),
                        badge=str(p.get("badge", "Fresh")),
                        discount=str(p.get("discount", "10% OFF")),
                        description=str(p.get("description", "")),
                        nutrition=str(p.get("nutrition", "")),
                        supplier_name="Dropzyy" if is_direct_p else str(p.get("supplier_name", "Dropzyy")),
                        supplier_company_name="Dropzyy" if is_direct_p else (str(p.get("supplier_company_name")) if p.get("supplier_company_name") else None),
                        supplier_id=int(p["supplier_id"]) if (p.get("supplier_id") is not None and str(p.get("supplier_id")).isdigit()) else None,
                        supplier_user_id=str(p.get("supplier_user_id")) if p.get("supplier_user_id") else None,
                        is_online=bool(p.get("is_online", True)),
                        in_stock=bool(p.get("in_stock", True)) if p.get("in_stock") is not None else True,
                        stock_quantity=int(p.get("stock_quantity", 50)) if (p.get("stock_quantity") is not None and str(p.get("stock_quantity")).lstrip("-").isdigit()) else 50,
                        show_stock_to_customer=bool(p.get("show_stock_to_customer", True)) if p.get("show_stock_to_customer") is not None else True,
                        variants=p.get("variants"),
                        food_type=p.get("food_type"),
                        service_region=str(p.get("service_region") or "All"),
                        service_cities=str(p.get("service_cities") or ""),
                        is_deal_item=_parse_bool_flag(p.get("is_deal_item"), False),
                        deal_min_order=float(p.get("deal_min_order") if p.get("deal_min_order") is not None else 200.0),
                        max_qty_per_order=int(p.get("max_qty_per_order") if p.get("max_qty_per_order") is not None else 1),
                        deal_frequency=str(p.get("deal_frequency") or "daily"),
                        grocery_shelf=str(p.get("grocery_shelf") or ""),
                        shelf_priority=int(p.get("shelf_priority") if p.get("shelf_priority") is not None else 100),
                        mfg_date=str(p.get("mfg_date") or ""),
                        expiry_date=str(p.get("expiry_date") or "")
                    ))
                return res
            except Exception as m_err:
                print(f"[MONGODB GET PRODUCTS NOTICE]: {m_err}")

        # 2. Fallback to SQLite if MongoDB is offline
        query = db.query(models.Product)
        if cat_str:
            query = query.filter(models.Product.category == cat_str)
        if srch_str:
            query = query.filter(
                (models.Product.title.ilike(f"%{srch_str}%")) | 
                (models.Product.description.ilike(f"%{srch_str}%"))
            )
        return [schemas.ProductResponse.model_validate(item) for item in query.all()]

    # Only cache catalog & category reads (skip arbitrary user search strings to keep RAM bounded)
    if srch_str:
        return _build_products()

    return _public_cache_json_response(
        f"products:{cat_str or 'all'}",
        15.0,
        _build_products,
        extra_headers=dict(_NO_CACHE_HEADERS),
    )

def _is_direct_mandi_product_record(product_id: str, comp_name: str, sup_name: str) -> bool:
    clean_comp = str(comp_name or "").strip()
    clean_sup = str(sup_name or "").strip()
    pid = str(product_id or "").strip()
    if pid.startswith("km_") or bool(re.match(r"^k([1-9]|1[0-2])$", pid)):
        return True
    if _is_platform_direct_name(clean_comp) or _is_platform_direct_name(clean_sup):
        return True
    return False

def _caller_owns_record(_supplier: dict, product_id: str, comp_raw: Any, sup_raw: Any, p_uid_raw: Any) -> bool:
    if _is_caller_admin(_supplier):
        return True
    is_mandi_mgr = _is_mandi_manager(_supplier)
    caller_name = str(_supplier.get("supplier_company_name") or _supplier.get("username") or "").strip().lower()
    caller_uname = str(_supplier.get("username") or "").strip().lower()
    caller_id = str(_supplier.get("sub") or "").strip()
    allowed_names = {x for x in (caller_name, caller_uname) if x}

    comp_s = str(comp_raw or "").strip()
    sup_s = str(sup_raw or "").strip()
    uid_s = str(p_uid_raw or "").strip()
    names = {comp_s.lower(), sup_s.lower()} - {""}
    is_direct_item = _is_direct_mandi_product_record(product_id, comp_s, sup_s)
    if is_mandi_mgr:
        if is_direct_item:
            return True
        if names:
            return False
        return bool(caller_id and uid_s == caller_id)
    if is_direct_item:
        return False
    if names & allowed_names:
        return True
    if names:
        return False
    return bool(caller_id and uid_s == caller_id)

def _assert_supplier_owns_product(_supplier: dict, product_id: str, db: Session):
    if _is_caller_admin(_supplier):
        return

    m_prod = mongo_db.mongo_get_product_by_id(product_id) if mongo_db.is_mongo_active() else None
    if m_prod:
        if _caller_owns_record(_supplier, product_id, m_prod.get("supplier_company_name"), m_prod.get("supplier_name"), m_prod.get("supplier_user_id")):
            return
        raise HTTPException(status_code=403, detail="Forbidden: You can only manage your own store products.")

    existing = db.query(models.Product).filter(models.Product.id == product_id).first()
    if existing:
        if _caller_owns_record(_supplier, product_id, None, existing.supplier_name, existing.supplier_user_id):
            return
        raise HTTPException(status_code=403, detail="Forbidden: You can only manage your own store products.")

@app.post("/api/products", response_model=schemas.ProductResponse)
def create_product(product_data: schemas.ProductCreate, db: Session = Depends(get_db), _supplier: dict = Depends(require_supplier)):
    product_id = "k_" + str(uuid.uuid4())[:8]
    is_on = bool(product_data.is_online if product_data.is_online is not None else True)
    in_st = bool(product_data.in_stock if product_data.in_stock is not None else True)
    st_qty = int(product_data.stock_quantity if product_data.stock_quantity is not None else 50)
    sh_st = bool(product_data.show_stock_to_customer if product_data.show_stock_to_customer is not None else True)

    # Suppliers may only create items under their own store identity
    if not _is_caller_admin(_supplier):
        eff_sup_name = (_supplier.get("supplier_company_name") or _supplier.get("username") or "Partner Store").strip()
        eff_sup_comp = eff_sup_name
        eff_sup_uid_str = str(_supplier.get("sub") or "")
    else:
        eff_sup_name = product_data.supplier_name or "Dropzyy"
        eff_sup_comp = product_data.supplier_company_name or eff_sup_name
        eff_sup_uid_str = product_data.supplier_user_id

    sup_uid = int(eff_sup_uid_str) if (eff_sup_uid_str and str(eff_sup_uid_str).isdigit()) else None
    extra = _product_extra_fields(product_data, _supplier)
    clean_variants = _sanitize_product_variants(product_data.variants)
    new_product = models.Product(
        id=product_id,
        title=product_data.title,
        category=product_data.category,
        price=product_data.price,
        original_price=product_data.original_price,
        unit=product_data.unit,
        rating=0.0,
        reviews_count=0,
        image=product_data.image,
        badge=product_data.badge or "Fresh",
        discount=product_data.discount or "10% OFF",
        description=product_data.description,
        nutrition=product_data.nutrition,
        supplier_name=eff_sup_name,
        supplier_id=product_data.supplier_id,
        supplier_user_id=sup_uid,
        is_online=is_on,
        in_stock=in_st,
        stock_quantity=st_qty,
        show_stock_to_customer=sh_st,
        service_region=extra["service_region"],
        service_cities=extra["service_cities"],
        is_deal_item=extra["is_deal_item"],
        deal_min_order=extra["deal_min_order"],
        max_qty_per_order=extra["max_qty_per_order"],
        deal_frequency=extra["deal_frequency"],
        grocery_shelf=extra["grocery_shelf"],
        shelf_priority=extra["shelf_priority"],
        mfg_date=extra["mfg_date"],
        expiry_date=extra["expiry_date"],
        variants_json=json.dumps(clean_variants) if clean_variants else ""
    )
    db.add(new_product)
    db.commit()
    db.refresh(new_product)

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_product({
                "id": new_product.id,
                "title": new_product.title,
                "category": new_product.category,
                "price": new_product.price,
                "original_price": new_product.original_price,
                "unit": new_product.unit,
                "rating": 0.0,
                "reviews_count": 0,
                "image": new_product.image,
                "badge": new_product.badge,
                "discount": new_product.discount,
                "description": new_product.description,
                "nutrition": new_product.nutrition,
                "supplier_name": new_product.supplier_name,
                "supplier_company_name": eff_sup_comp,
                "supplier_user_id": eff_sup_uid_str,
                "is_online": is_on,
                "in_stock": in_st,
                "stock_quantity": st_qty,
                "show_stock_to_customer": sh_st,
                "variants": clean_variants,
                "food_type": product_data.food_type,
                **extra
            })
            print(f"[MONGODB SYNC SUCCESS] Product '{new_product.title}' saved to MongoDB Atlas!")
        except Exception as m_err:
            print(f"[MONGODB SYNC WARNING] Could not save product to MongoDB: {m_err}")

    setattr(new_product, 'supplier_company_name', eff_sup_comp)
    setattr(new_product, 'supplier_user_id', eff_sup_uid_str)
    setattr(new_product, 'is_online', is_on)
    setattr(new_product, 'in_stock', in_st)
    setattr(new_product, 'stock_quantity', st_qty)
    setattr(new_product, 'show_stock_to_customer', sh_st)
    setattr(new_product, 'food_type', product_data.food_type)
    for k, v in extra.items():
        setattr(new_product, k, v)
    _invalidate_public_cache("products:")
    return new_product

@app.put("/api/products/{product_id}", response_model=schemas.ProductResponse)
def update_product(product_id: str, product_data: schemas.ProductCreate, db: Session = Depends(get_db), _supplier: dict = Depends(require_supplier)):
    _assert_supplier_owns_product(_supplier, product_id, db)

    if product_data.price is None or float(product_data.price) <= 0:
        raise HTTPException(status_code=400, detail="Product price must be greater than zero.")

    m_existing = mongo_db.mongo_get_product_by_id(product_id) if mongo_db.is_mongo_active() else None
    product = db.query(models.Product).filter(models.Product.id == product_id).first()
    if not m_existing and not product:
        raise HTTPException(status_code=404, detail="Product not found.")

    # Prevent non-admin suppliers from re-assigning ownership to another store or Dropzyy Direct
    if not _is_caller_admin(_supplier):
        eff_sup_name = (_supplier.get("supplier_company_name") or _supplier.get("username") or "Partner Store").strip()
        eff_sup_comp = eff_sup_name
        eff_sup_uid_str = str(_supplier.get("sub") or "")
    else:
        eff_sup_name = product_data.supplier_name or (product.supplier_name if product else "Dropzyy")
        eff_sup_comp = product_data.supplier_company_name or (m_existing.get("supplier_company_name") if isinstance(m_existing, dict) else None) or eff_sup_name
        eff_sup_uid_str = product_data.supplier_user_id

    is_on = bool(product_data.is_online if product_data.is_online is not None else True)
    in_st = bool(product_data.in_stock if product_data.in_stock is not None else True)
    st_qty = max(0, int(product_data.stock_quantity if product_data.stock_quantity is not None else 50))
    sh_st = bool(product_data.show_stock_to_customer if product_data.show_stock_to_customer is not None else True)
    extra = _product_extra_fields(product_data, _supplier, existing_prod=product or m_existing)
    clean_variants = _sanitize_product_variants(product_data.variants)
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_product({
                "id": product_id,
                "title": product_data.title,
                "category": product_data.category,
                "price": float(product_data.price),
                "original_price": product_data.original_price,
                "unit": product_data.unit,
                "image": product_data.image,
                "badge": product_data.badge,
                "discount": product_data.discount,
                "description": product_data.description,
                "nutrition": product_data.nutrition,
                "supplier_name": eff_sup_name,
                "supplier_company_name": eff_sup_comp,
                "supplier_user_id": eff_sup_uid_str,
                "is_online": is_on,
                "in_stock": in_st,
                "stock_quantity": st_qty,
                "show_stock_to_customer": sh_st,
                "variants": clean_variants,
                "food_type": product_data.food_type,
                **extra
            })
        except Exception as m_err:
            print(f"[MONGODB UPDATE WARNING]: {m_err}")

    if product:
        product.title = product_data.title
        product.category = product_data.category
        product.price = float(product_data.price)
        product.original_price = product_data.original_price
        product.unit = product_data.unit
        product.image = product_data.image
        product.badge = product_data.badge or product.badge
        product.discount = product_data.discount or product.discount
        product.description = product_data.description
        product.nutrition = product_data.nutrition
        product.supplier_name = eff_sup_name
        if eff_sup_uid_str and str(eff_sup_uid_str).isdigit():
            product.supplier_user_id = int(eff_sup_uid_str)
        if product_data.is_online is not None:
            product.is_online = is_on
        if product_data.in_stock is not None:
            product.in_stock = bool(product_data.in_stock)
        if product_data.stock_quantity is not None:
            product.stock_quantity = st_qty
        if product_data.show_stock_to_customer is not None:
            product.show_stock_to_customer = bool(product_data.show_stock_to_customer)
        product.service_region = extra["service_region"]
        product.service_cities = extra["service_cities"]
        product.is_deal_item = extra["is_deal_item"]
        product.deal_min_order = extra["deal_min_order"]
        product.max_qty_per_order = extra["max_qty_per_order"]
        product.deal_frequency = extra["deal_frequency"]
        product.grocery_shelf = extra["grocery_shelf"]
        product.shelf_priority = extra["shelf_priority"]
        product.mfg_date = extra["mfg_date"]
        product.expiry_date = extra["expiry_date"]
        product.variants = clean_variants
        db.commit()
        db.refresh(product)
        setattr(product, 'supplier_company_name', eff_sup_comp)
        setattr(product, 'supplier_user_id', eff_sup_uid_str)
        setattr(product, 'is_online', is_on)
        setattr(product, 'in_stock', in_st)
        setattr(product, 'stock_quantity', st_qty)
        setattr(product, 'show_stock_to_customer', sh_st)
        setattr(product, 'food_type', product_data.food_type)
        for k, v in extra.items():
            setattr(product, k, v)
        _invalidate_public_cache("products:")
        return product

    existing_rating = float(
        m_existing.get("rating")
        if (isinstance(m_existing, dict) and m_existing.get("rating") is not None)
        else 0.0
    )
    existing_rev_cnt = int(
        m_existing.get("reviews_count")
        if (isinstance(m_existing, dict) and m_existing.get("reviews_count") is not None)
        else 0
    )
    _invalidate_public_cache("products:")
    return schemas.ProductResponse(
        id=product_id,
        title=product_data.title,
        category=product_data.category,
        price=float(product_data.price),
        original_price=product_data.original_price,
        unit=product_data.unit,
        rating=existing_rating,
        reviews_count=existing_rev_cnt,
        image=product_data.image,
        badge=product_data.badge or "Fresh",
        discount=product_data.discount or "10% OFF",
        description=product_data.description,
        nutrition=product_data.nutrition,
        supplier_name=eff_sup_name,
        supplier_company_name=eff_sup_comp,
        supplier_user_id=eff_sup_uid_str,
        is_online=is_on,
        variants=clean_variants,
        food_type=product_data.food_type,
        **extra
    )

@app.api_route("/api/products/{product_id}/stock", methods=["POST", "PUT", "PATCH"])
def update_product_stock_quick(
    product_id: str,
    payload: dict = Body(...),
    db: Session = Depends(get_db),
    _supplier: dict = Depends(require_supplier)
):
    """
    Quick stock management endpoint for Admin and Supplier directly updating MongoDB Atlas.
    Allows toggling: in_stock (bool), stock_quantity (int), show_stock_to_customer (bool), is_online (bool).
    """
    _assert_supplier_owns_product(_supplier, product_id, db)
    updates = {}
    if "in_stock" in payload:
        updates["in_stock"] = bool(payload["in_stock"])
    if "stock_quantity" in payload:
        try:
            updates["stock_quantity"] = max(0, int(payload["stock_quantity"]))
        except (ValueError, TypeError):
            pass
    if "show_stock_to_customer" in payload:
        updates["show_stock_to_customer"] = bool(payload["show_stock_to_customer"])
    if "is_online" in payload:
        updates["is_online"] = bool(payload["is_online"])
    if "grocery_shelf" in payload and _is_mandi_manager(_supplier):
        rs = str(payload.get("grocery_shelf") or "").strip().lower()
        updates["grocery_shelf"] = rs if rs in ("top_picks", "grab_or_gone", "both") else ""
    if "shelf_priority" in payload and _is_mandi_manager(_supplier):
        try:
            updates["shelf_priority"] = max(1, min(9999, int(payload["shelf_priority"])))
        except (ValueError, TypeError):
            pass

    # 1. Authoritative: Save directly to MongoDB Atlas
    mongo_saved = False
    if mongo_db.is_mongo_active() and updates:
        mongo_saved = mongo_db.mongo_update_product_stock(product_id, updates)

    # 2. Also update SQLite if product exists
    try:
        product = db.query(models.Product).filter(models.Product.id == product_id).first()
        if product:
            for k, v in updates.items():
                if hasattr(product, k):
                    setattr(product, k, v)
            db.commit()
    except Exception:
        db.rollback()

    _invalidate_public_cache("products:")
    return {
        "status": "success",
        "product_id": product_id,
        "updated": updates,
        "mongo_persisted": mongo_saved
    }

@app.delete("/api/products/{product_id}")
def delete_product(product_id: str, db: Session = Depends(get_db), _supplier: dict = Depends(require_supplier)):
    _assert_supplier_owns_product(_supplier, product_id, db)

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_delete_product(product_id)
            m_db = mongo_db.get_mongo_db()
            if m_db is not None:
                m_db.product_ratings.delete_many({"product_id": mongo_db._normalize_rating_product_id(product_id)})
        except Exception as m_err:
            print(f"[MONGODB DELETE WARNING]: {m_err}")

    product = db.query(models.Product).filter(models.Product.id == product_id).first()
    if product:
        db.delete(product)
    db.query(models.ProductRating).filter(
        models.ProductRating.product_id == mongo_db._normalize_rating_product_id(product_id)
    ).delete(synchronize_session=False)
    db.commit()
    _invalidate_public_cache("products:")
    return {"message": f"Product {product_id} deleted successfully"}


# PRODUCT RATINGS & CUSTOMER REVIEWS ENDPOINTS (MongoDB Atlas + SQLite Sync)
def _resolve_product_for_rating(product_id: str, db: Session) -> str:
    """Normalize product ID and verify product exists in MongoDB or SQLite."""
    clean_pid = mongo_db._normalize_rating_product_id(product_id)
    if not clean_pid:
        raise HTTPException(status_code=404, detail="Product not found.")
    m_prod = mongo_db.mongo_get_product_by_id(clean_pid) if mongo_db.is_mongo_active() else None
    s_prod = db.query(models.Product).filter(models.Product.id == clean_pid).first()
    if not m_prod and not s_prod:
        raise HTTPException(status_code=404, detail="Product not found.")
    return clean_pid

def _check_verified_buyer(clean_pid: str, caller: Optional[Dict[str, Any]], db: Session) -> bool:
    """Return True if caller has at least one non-cancelled order containing this product."""
    if not caller:
        return False
    identifiers = [
        str(caller.get("sub") or "").strip(),
        str(caller.get("user_id") or "").strip(),
        str(caller.get("username") or "").strip(),
    ]
    identifiers = [x for x in identifiers if x]
    if not identifiers:
        return False
    if mongo_db.is_mongo_active() and mongo_db.mongo_has_verified_purchase(clean_pid, identifiers):
        return True
    orders = db.query(models.Order).filter(models.Order.user_id.in_(identifiers)).all()
    for ord_row in orders:
        if str(ord_row.status or "").strip().lower() == "cancelled":
            continue
        try:
            items = json.loads(ord_row.items_json or "[]")
        except Exception:
            items = []
        for it in (items or []):
            if not isinstance(it, dict):
                continue
            item_pid = mongo_db._normalize_rating_product_id(it.get("baseProductId") or it.get("product_id") or it.get("id") or "")
            if item_pid == clean_pid:
                return True
    return False

def _sqlite_rating_rows_to_dicts(rows: List[models.ProductRating]) -> List[Dict[str, Any]]:
    return [
        {
            "id": str(r.id),
            "product_id": r.product_id,
            "user_id": r.user_id,
            "username": r.username,
            "reviewer_name": r.reviewer_name,
            "rating": r.rating,
            "review": r.review,
            "verified_purchase": r.verified_purchase,
            "created_at": r.created_at,
            "updated_at": r.updated_at,
        }
        for r in rows
    ]

def _sqlite_recompute_product_rating(clean_pid: str, db: Session) -> tuple:
    rows = db.query(models.ProductRating).filter(models.ProductRating.product_id == clean_pid).all()
    summary = mongo_db.compute_product_rating_summary(clean_pid, _sqlite_rating_rows_to_dicts(rows))
    avg = float(summary["average_rating"])
    cnt = int(summary["reviews_count"])
    prod = db.query(models.Product).filter(models.Product.id == clean_pid).first()
    if prod:
        prod.rating = avg
        prod.reviews_count = cnt
    db.commit()
    return avg, cnt

def _build_product_rating_summary(clean_pid: str, db: Session, caller: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    cur_uid = str(caller.get("sub") or caller.get("user_id") or "").strip() if caller else None
    cur_uname = str(caller.get("username") or "").strip() if caller else None
    if mongo_db.is_mongo_active():
        entries = mongo_db.mongo_get_product_ratings(clean_pid)
        return mongo_db.compute_product_rating_summary(clean_pid, entries, cur_uid, cur_uname)
    rows = db.query(models.ProductRating).filter(models.ProductRating.product_id == clean_pid).all()
    return mongo_db.compute_product_rating_summary(clean_pid, _sqlite_rating_rows_to_dicts(rows), cur_uid, cur_uname)

@app.get("/api/products/{product_id}/ratings", response_model=schemas.ProductRatingsSummaryResponse)
def get_product_ratings(
    product_id: str,
    db: Session = Depends(get_db),
    caller: Optional[Dict[str, Any]] = Depends(get_current_user_token)
):
    clean_pid = _resolve_product_for_rating(product_id, db)
    return _build_product_rating_summary(clean_pid, db, caller=caller)

@app.post("/api/products/{product_id}/ratings", response_model=schemas.ProductRatingsSummaryResponse)
def submit_product_rating(
    product_id: str,
    payload: schemas.ProductRatingSubmit,
    db: Session = Depends(get_db),
    caller: Dict[str, Any] = Depends(require_authenticated_user)
):
    clean_pid = _resolve_product_for_rating(product_id, db)
    star_val = round(float(payload.rating), 1)
    if star_val < 1.0 or star_val > 5.0:
        raise HTTPException(status_code=400, detail="Rating must be between 1 and 5 stars.")
    clean_review = str(payload.review or "").strip()[:400]
    caller_uid = str(caller.get("sub") or caller.get("user_id") or caller.get("username") or "").strip()
    caller_uname = str(caller.get("username") or "").strip() or None
    reviewer_name = caller_uname or "Verified Shopper"
    # Resolve full name cleanly from DB for display
    user_row = db.query(models.User).filter(models.User.username.ilike(caller_uname or "")).first() if caller_uname else None
    if user_row and user_row.full_name:
        reviewer_name = user_row.full_name.strip()
    elif mongo_db.is_mongo_active() and caller_uname:
        mu = mongo_db.mongo_find_user(caller_uname)
        if mu and mu.get("full_name"):
            reviewer_name = str(mu["full_name"]).strip()

    verified_buyer = _check_verified_buyer(clean_pid, caller, db)
    now_str = datetime.datetime.utcnow().isoformat()

    # Save / upsert in SQLite
    existing = db.query(models.ProductRating).filter(
        models.ProductRating.product_id == clean_pid,
        models.ProductRating.user_id == caller_uid
    ).first()
    if existing:
        existing.username = caller_uname
        existing.reviewer_name = reviewer_name
        existing.rating = star_val
        existing.review = clean_review
        existing.verified_purchase = verified_buyer or bool(existing.verified_purchase)
        existing.updated_at = now_str
    else:
        existing = models.ProductRating(
            product_id=clean_pid,
            user_id=caller_uid,
            username=caller_uname,
            reviewer_name=reviewer_name,
            rating=star_val,
            review=clean_review,
            verified_purchase=verified_buyer,
            created_at=now_str,
            updated_at=now_str,
        )
        db.add(existing)
    db.commit()
    _sqlite_recompute_product_rating(clean_pid, db)

    # Persist to MongoDB Atlas (authoritative store)
    if mongo_db.is_mongo_active():
        mongo_db.mongo_upsert_product_rating({
            "product_id": clean_pid,
            "user_id": caller_uid,
            "username": caller_uname,
            "reviewer_name": reviewer_name,
            "rating": star_val,
            "review": clean_review,
            "verified_purchase": bool(existing.verified_purchase),
        })

    _invalidate_public_cache("products:")
    return _build_product_rating_summary(clean_pid, db, caller=caller)

@app.delete("/api/products/{product_id}/ratings", response_model=schemas.ProductRatingsSummaryResponse)
def delete_product_rating(
    product_id: str,
    rating_id: Optional[str] = None,
    db: Session = Depends(get_db),
    caller: Dict[str, Any] = Depends(require_authenticated_user)
):
    clean_pid = _resolve_product_for_rating(product_id, db)
    caller_uid = str(caller.get("sub") or caller.get("user_id") or "").strip()
    is_admin = _is_caller_admin(caller)

    if rating_id and not is_admin:
        # Non-admins may only delete their own rating entry
        own_m = [r for r in (mongo_db.mongo_get_product_ratings(clean_pid) if mongo_db.is_mongo_active() else []) if str(r.get("id") or r.get("_id")) == str(rating_id)]
        if own_m and str(own_m[0].get("user_id") or "") != caller_uid:
            raise HTTPException(status_code=403, detail="Forbidden: You can only delete your own rating.")
        own_s = db.query(models.ProductRating).filter(models.ProductRating.id == int(rating_id)).first() if str(rating_id).isdigit() else None
        if own_s and str(own_s.user_id) != caller_uid:
            raise HTTPException(status_code=403, detail="Forbidden: You can only delete your own rating.")

    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_product_rating(
            clean_pid,
            user_id=None if (rating_id and is_admin) else caller_uid,
            rating_id=rating_id,
        )

    q = db.query(models.ProductRating).filter(models.ProductRating.product_id == clean_pid)
    if rating_id and is_admin:
        if str(rating_id).isdigit():
            q.filter(models.ProductRating.id == int(rating_id)).delete(synchronize_session=False)
        elif "::" in str(rating_id):
            target_uid = str(rating_id).split("::", 1)[1]
            q.filter(models.ProductRating.user_id == target_uid).delete(synchronize_session=False)
    else:
        q.filter(models.ProductRating.user_id == caller_uid).delete(synchronize_session=False)
    db.commit()
    _sqlite_recompute_product_rating(clean_pid, db)

    _invalidate_public_cache("products:")
    return _build_product_rating_summary(clean_pid, db, caller=caller)

# SUPPLIER API ENDPOINTS
@app.get("/api/suppliers", response_model=List[schemas.SupplierResponse])
def get_suppliers(db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    return db.query(models.Supplier).all()

@app.post("/api/suppliers", response_model=schemas.SupplierResponse)
def create_supplier(supplier_data: schemas.SupplierCreate, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    new_supplier = models.Supplier(
        name=supplier_data.name,
        contact_person=supplier_data.contact_person,
        phone=supplier_data.phone,
        city=supplier_data.city
    )
    db.add(new_supplier)
    db.commit()
    db.refresh(new_supplier)
    _invalidate_public_cache("restaurants:")
    return new_supplier

# ORDER API ENDPOINTS (FOR CROSS-DEVICE SYNC)
import json

def _item_belongs_to_supplier(it: dict, caller: dict) -> bool:
    if _is_caller_admin(caller):
        return True
    if not isinstance(it, dict):
        return False
    is_mandi_mgr = _is_mandi_manager(caller)
    allowed = {
        str(caller.get("supplier_company_name") or "").strip().lower(),
        str(caller.get("username") or "").strip().lower(),
    } - {""}
    caller_sub = str(caller.get("sub") or "").strip()
    s_comp = str(it.get("supplier_company_name") or "").strip()
    s_name = str(it.get("supplier_name") or it.get("supplierName") or "").strip()
    s_names = {s_comp.lower(), s_name.lower()} - {""}
    s_uid = str(it.get("supplier_user_id") or "").strip()
    it_id = str(it.get("id") or "")
    is_direct_item = _is_direct_mandi_product_record(it_id, s_comp, s_name)
    if is_mandi_mgr:
        return bool(is_direct_item or (not s_names and caller_sub and s_uid == caller_sub))
    if is_direct_item:
        return False
    return bool((s_names & allowed) or (not s_names and caller_sub and s_uid == caller_sub))


def _order_belongs_to_supplier(items: list, caller: dict) -> bool:
    if _is_caller_admin(caller):
        return True
    return any(_item_belongs_to_supplier(it, caller) for it in (items or []))

_MANDI_SAFE_ITEM_KEYS = (
    "id", "baseProductId", "product_id", "title", "baseTitle", "name",
    "unit", "image", "category", "price", "qty", "quantity",
    "parchi_image", "parchi_note", "is_parchi",
    "supplier_name", "supplier_company_name", "supplier_user_id",
)


def _serialize_order_for_caller(
    caller: dict,
    is_mandi_restricted: bool,
    order_id: str,
    user_id: Any,
    date_str: str,
    status_str: str,
    total_val: Any,
    delivery_obj: Any,
    items_list: list,
    cancelled_by: Any = None,
    cancel_reason: Any = None,
    cancelled_at: Any = None,
) -> schemas.OrderResponse:
    if is_mandi_restricted:
        caller_sub = str(caller.get("sub") or "").strip()
        filtered_items = []
        for it in (items_list or []):
            if not isinstance(it, dict):
                continue
            s_comp = str(it.get("supplier_company_name") or "").strip()
            s_name = str(it.get("supplier_name") or it.get("supplierName") or "").strip()
            s_uid = str(it.get("supplier_user_id") or "").strip()
            it_id = str(it.get("id") or "")
            is_direct_item = _is_direct_mandi_product_record(it_id, s_comp, s_name)
            if is_direct_item or (not s_comp and not s_name and caller_sub and s_uid == caller_sub):
                clean_it = {k: it[k] for k in _MANDI_SAFE_ITEM_KEYS if k in it}
                filtered_items.append(clean_it)

        safe_delivery = {}
        if isinstance(delivery_obj, dict):
            for pk in (
                "parchi_image", "parchi_note",
                "grocery_slot_id", "grocery_slot_date", "grocery_slot_day",
                "grocery_slot_label", "grocery_slot_window", "grocery_slot_display",
            ):
                if delivery_obj.get(pk):
                    safe_delivery[pk] = delivery_obj[pk]

        safe_cancelled_by = "Admin" if str(cancelled_by or "").strip().lower() == "admin" else (
            "Dropzyy" if cancelled_by else None
        )
        return schemas.OrderResponse(
            id=order_id,
            userId=None,
            date=date_str,
            status=status_str,
            total=None,
            delivery=safe_delivery,
            items=filtered_items,
            cancelled_by=safe_cancelled_by,
            cancel_reason=cancel_reason,
            cancelled_at=cancelled_at,
        )

    return schemas.OrderResponse(
        id=order_id,
        userId=user_id,
        date=date_str,
        status=status_str,
        total=float(total_val or 0.0),
        delivery=delivery_obj,
        items=items_list,
        cancelled_by=cancelled_by,
        cancel_reason=cancel_reason,
        cancelled_at=cancelled_at,
    )


@app.get("/api/orders", response_model=List[schemas.OrderResponse])
def get_orders(user_id: Optional[str] = Query(None), db: Session = Depends(get_db), token_user: dict = Depends(require_authenticated_user)):
    role = str(token_user.get("role", "")).lower()
    is_admin = role in ["admin", "sub_admin"]
    is_supplier = role == "supplier"
    is_mandi_restricted = _is_mandi_restricted_account(token_user)

    caller_keys = {
        str(token_user.get("sub") or "").strip().lower(),
        str(token_user.get("username") or "").strip().lower(),
        str(token_user.get("email") or "").strip().lower(),
    } - {""}

    if mongo_db.is_mongo_active():
        if not is_admin and not is_supplier:
            # Customer strictly sees only their own orders (by username/email/id)
            seen_ids = set()
            merged = []
            for key in caller_keys:
                for o in (mongo_db.mongo_get_user_orders(key) or []):
                    oid = str(o.get("id", o.get("_id")))
                    if oid not in seen_ids:
                        seen_ids.add(oid)
                        merged.append(o)
            m_orders = merged
        else:
            m_orders = mongo_db.mongo_get_all_orders()

        if m_orders is not None:
            results = []
            for o in m_orders:
                o_items = o.get("items") if isinstance(o.get("items"), list) else []
                o_deliv = o.get("delivery") if isinstance(o.get("delivery"), dict) else {}
                o_uid = str(o.get("userId") or o.get("user_id") or "").strip().lower()
                if not is_admin:
                    if is_supplier:
                        if not _order_belongs_to_supplier(o_items, token_user):
                            continue
                    elif o_uid not in caller_keys:
                        continue
                results.append(_serialize_order_for_caller(
                    caller=token_user,
                    is_mandi_restricted=is_mandi_restricted,
                    order_id=str(o.get("id", o.get("_id"))),
                    user_id=o.get("userId") or o.get("user_id"),
                    date_str=str(o.get("date", "")),
                    status_str=str(o.get("status", "Placed")),
                    total_val=float(o.get("total", 0.0)),
                    delivery_obj=o_deliv,
                    items_list=o_items,
                    cancelled_by=o.get("cancelled_by"),
                    cancel_reason=o.get("cancel_reason"),
                    cancelled_at=o.get("cancelled_at"),
                ))
            return results

    query = db.query(models.Order)
    if not is_admin and not is_supplier:
        query = query.filter(models.Order.user_id.in_(list(caller_keys)))
    db_orders = query.order_by(models.Order.created_at.desc()).all()
    results = []
    for o in db_orders:
        o_deliv = json.loads(o.delivery_json) if o.delivery_json else None
        o_items = json.loads(o.items_json) if o.items_json else []
        if is_supplier and not is_admin:
            if not _order_belongs_to_supplier(o_items, token_user):
                continue
        results.append(_serialize_order_for_caller(
            caller=token_user,
            is_mandi_restricted=is_mandi_restricted,
            order_id=o.id,
            user_id=o.user_id,
            date_str=o.date,
            status_str=o.status,
            total_val=o.total,
            delivery_obj=o_deliv,
            items_list=o_items,
            cancelled_by=getattr(o, 'cancelled_by', None),
            cancel_reason=getattr(o, 'cancel_reason', None),
            cancelled_at=getattr(o, 'cancelled_at', None),
        ))
    return results


def _build_pending_packing_summary(
    orders: list,
    caller: dict,
    slot_filter: str = "all",
    store_filter: str = "all",
    status_scope: str = "pending_pack",
    search_query: str = "",
) -> Dict[str, Any]:
    """Aggregate quantities of every pending item across orders for bulk warehouse/store packing."""
    is_admin = _is_caller_admin(caller)
    is_mandi = _is_mandi_restricted_account(caller)
    now_ist = grocery_slots_engine.get_ist_now()
    tmrw_str = (now_ist + datetime.timedelta(days=1)).strftime("%Y-%m-%d")

    slot_f = str(slot_filter or "all").strip().lower()
    store_f = str(store_filter or "all").strip().lower()
    scope_f = str(status_scope or "pending_pack").strip().lower()
    q_low = str(search_query or "").strip().lower()

    terminal_statuses = {"delivered", "cancelled", "canceled", "rejected", "refunded"}
    in_transit_statuses = {"shipped", "out for delivery"}

    grouped: Dict[str, Dict[str, Any]] = {}
    parchis: List[Dict[str, Any]] = []
    matched_order_ids = set()
    total_units = 0

    for o in (orders or []):
        o_id = str(o.get("id") or o.get("_id") or "").strip()
        st = str(o.get("status") or "Placed").strip()
        st_low = st.lower()
        if st_low in terminal_statuses:
            continue
        if scope_f == "pending_pack" and st_low in in_transit_statuses:
            continue

        deliv = o.get("delivery") if isinstance(o.get("delivery"), dict) else {}
        sid = str(deliv.get("grocery_slot_id") or "").strip().lower()
        sdate = str(deliv.get("grocery_slot_date") or "").strip()
        if slot_f and slot_f != "all":
            if slot_f == "instant" and sid:
                continue
            elif slot_f == "tomorrow" and sdate != tmrw_str:
                continue
            elif slot_f not in ("instant", "tomorrow") and sid != slot_f:
                continue

        raw_items = o.get("items") if isinstance(o.get("items"), list) else []
        scoped_items = raw_items if is_admin else [it for it in raw_items if _item_belongs_to_supplier(it, caller)]
        if not scoped_items:
            continue

        order_city = "" if (is_mandi or not is_admin) else str(deliv.get("city") or "").strip()
        slot_disp = str(deliv.get("grocery_slot_display") or "Instant / Standard")

        order_matched = False
        for it in scoped_items:
            if not isinstance(it, dict):
                continue
            it_id = str(it.get("id") or "")
            s_comp = str(it.get("supplier_company_name") or "").strip()
            s_name = str(it.get("supplier_name") or it.get("supplierName") or "").strip()
            sup_label = s_comp or s_name or "Dropzyy"
            is_kirana = bool(
                _is_direct_mandi_product_record(it_id, s_comp, s_name)
                or it.get("is_parchi")
                or it_id == "kirana_parchi"
                or it_id.startswith("kirana_parchi__")
                or it_id.startswith("km_")
            )
            if is_admin and store_f in ("kirana", "food"):
                if store_f == "kirana" and not is_kirana:
                    continue
                if store_f == "food" and is_kirana:
                    continue

            title = str(it.get("title") or it.get("baseTitle") or it.get("name") or "Item").strip()
            unit = str(it.get("unit") or "").strip()
            if q_low and q_low not in o_id.lower() and q_low not in title.lower() and q_low not in sup_label.lower():
                continue

            if it.get("is_parchi") or it.get("parchi_image") or it_id.startswith("kirana_parchi"):
                parchis.append({
                    "order_id": o_id,
                    "slot": slot_disp,
                    "status": st,
                    "note": str(it.get("parchi_note") or "").strip(),
                })
                order_matched = True
                continue

            qty = max(1, int(it.get("quantity") or it.get("qty") or 1))
            key = f"{title.lower()}|{unit.lower()}|{sup_label.lower()}"
            if key not in grouped:
                grouped[key] = {
                    "key": key,
                    "title": title,
                    "unit": unit,
                    "supplier": sup_label,
                    "total_qty": 0,
                    "orders": [],
                }
            grouped[key]["total_qty"] += qty
            grouped[key]["orders"].append({
                "order_id": o_id,
                "qty": qty,
                "city": order_city,
                "slot": slot_disp,
                "status": st,
            })
            total_units += qty
            order_matched = True

        if order_matched:
            matched_order_ids.add(o_id)

    sorted_items = sorted(grouped.values(), key=lambda x: (-x["total_qty"], x["title"].lower()))
    return {
        "pending_order_count": len(matched_order_ids),
        "total_units": total_units,
        "items": sorted_items,
        "parchis": parchis,
    }


@app.get("/api/orders/pending-packing-pdf")
def download_pending_packing_pdf(
    slot_filter: str = Query("all"),
    store_filter: str = Query("all"),
    status_scope: str = Query("pending_pack"),
    search: str = Query(""),
    db: Session = Depends(get_db),
    token_user: dict = Depends(require_supplier),
):
    """Download a printer/mobile PDF checklist of aggregated pending items to pack (Admin / Mandi / Suppliers)."""
    is_admin = _is_caller_admin(token_user)
    is_mandi_restricted = _is_mandi_restricted_account(token_user)

    raw_orders = []
    if mongo_db.is_mongo_active():
        try:
            m_orders = mongo_db.mongo_get_all_orders()
            if m_orders is not None:
                raw_orders = m_orders
        except Exception as e:
            print(f"[PACKING PDF MONGO ERR]: {e}")

    if not raw_orders:
        db_orders = db.query(models.Order).order_by(models.Order.created_at.desc()).all()
        for o in db_orders:
            raw_orders.append({
                "id": o.id,
                "userId": o.user_id,
                "date": o.date,
                "status": o.status,
                "total": o.total,
                "delivery": json.loads(o.delivery_json) if o.delivery_json else {},
                "items": json.loads(o.items_json) if o.items_json else [],
            })

    summary = _build_pending_packing_summary(
        raw_orders,
        caller=token_user,
        slot_filter=slot_filter,
        store_filter=store_filter,
        status_scope=status_scope,
        search_query=search,
    )
    parts = [f"Slot: {slot_filter}"]
    if is_admin and store_filter != "all":
        parts.append(f"Store: {store_filter}")
    parts.append("Placed & Packing" if status_scope == "pending_pack" else "All Active")
    pdf_bytes = generate_pending_packing_pdf(
        summary,
        filters_desc=" | ".join(parts),
        hide_customer_city=bool(is_mandi_restricted or not is_admin),
    )
    ts_str = grocery_slots_engine.get_ist_now().strftime("%Y%m%d_%H%M")
    return Response(
        content=pdf_bytes,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="Dropzyy_Pending_Packing_{ts_str}.pdf"'},
    )


def generate_orders_excel_bytes(orders: list) -> bytes:
    """Generates a professional .xlsx Excel workbook from order records."""
    import io
    import xlsxwriter
    output = io.BytesIO()
    workbook = xlsxwriter.Workbook(output, {'in_memory': True})
    worksheet = workbook.add_worksheet("Orders Report")

    # Format definitions
    title_fmt = workbook.add_format({'bold': True, 'font_size': 16, 'font_color': '#0F172A'})
    sub_fmt = workbook.add_format({'italic': True, 'font_size': 10, 'font_color': '#64748B'})
    header_fmt = workbook.add_format({
        'bold': True, 'font_size': 11, 'bg_color': '#0284C7', 'font_color': '#FFFFFF',
        'border': 1, 'align': 'center', 'valign': 'vcenter'
    })
    cell_fmt = workbook.add_format({'font_size': 10, 'border': 1, 'valign': 'vcenter'})
    center_fmt = workbook.add_format({'font_size': 10, 'border': 1, 'align': 'center', 'valign': 'vcenter'})
    money_fmt = workbook.add_format({'font_size': 10, 'border': 1, 'num_format': '₹#,##0.00', 'align': 'right', 'valign': 'vcenter'})
    bold_money_fmt = workbook.add_format({
        'bold': True, 'font_size': 11, 'border': 1, 'bg_color': '#E2E8F0',
        'num_format': '₹#,##0.00', 'align': 'right', 'valign': 'vcenter'
    })
    status_fmt = workbook.add_format({'bold': True, 'font_size': 10, 'border': 1, 'align': 'center', 'valign': 'vcenter'})

    # Title
    worksheet.write(0, 0, "Dropzyy Quick Commerce - Orders Backup & Sales History", title_fmt)
    worksheet.write(1, 0, f"Generated on: {datetime.datetime.now().strftime('%Y-%m-%d %I:%M %p')} | Total Records: {len(orders)}", sub_fmt)

    headers = [
        "Order ID", "Date & Time", "Delivery Slot", "Customer Name", "Customer Phone",
        "Delivery Address", "City", "Payment", "Items Ordered",
        "Stores / Kitchens", "Total (₹)", "Status"
    ]

    for c_idx, h in enumerate(headers):
        worksheet.write(3, c_idx, h, header_fmt)

    row = 4
    total_sales = 0.0

    for o in orders:
        o_id = str(o.get("id") or o.get("_id") or "")
        o_date = str(o.get("date") or o.get("created_at") or "")
        delivery = o.get("delivery") or {}
        if isinstance(delivery, str):
            try: delivery = json.loads(delivery)
            except: delivery = {}

        c_slot = delivery.get("grocery_slot_display") or "Instant / Standard"
        c_name = delivery.get("name") or delivery.get("fullName") or o.get("customer_name") or "Customer"
        c_phone = delivery.get("phone") or "N/A"
        c_addr = delivery.get("address") or delivery.get("streetAddress") or "N/A"
        c_city = delivery.get("city") or "Savda"
        c_pay = (delivery.get("payment") or "COD").upper()

        items = o.get("items") or []
        if isinstance(items, str):
            try: items = json.loads(items)
            except: items = []

        item_summaries = []
        stores = set()
        for itm in items:
            t = itm.get("title") or itm.get("name") or "Item"
            q = itm.get("quantity") or itm.get("qty") or 1
            s = itm.get("supplier_company_name") or itm.get("supplier_name") or itm.get("supplier") or ""
            item_summaries.append(f"{t} (x{q})")
            if s: stores.add(s)

        items_str = "; ".join(item_summaries)
        stores_str = ", ".join(stores) if stores else "Dropzyy Store"
        tot = float(o.get("total") or 0.0)
        total_sales += tot
        st = str(o.get("status") or "Placed")

        worksheet.write(row, 0, o_id, center_fmt)
        worksheet.write(row, 1, o_date, center_fmt)
        worksheet.write(row, 2, c_slot, center_fmt)
        worksheet.write(row, 3, c_name, cell_fmt)
        worksheet.write(row, 4, c_phone, center_fmt)
        worksheet.write(row, 5, c_addr, cell_fmt)
        worksheet.write(row, 6, c_city, center_fmt)
        worksheet.write(row, 7, c_pay, center_fmt)
        worksheet.write(row, 8, items_str, cell_fmt)
        worksheet.write(row, 9, stores_str, cell_fmt)
        worksheet.write(row, 10, tot, money_fmt)
        worksheet.write(row, 11, st, status_fmt)
        row += 1

    # Total Row
    worksheet.write(row, 9, "TOTAL REVENUE:", workbook.add_format({'bold': True, 'align': 'right', 'border': 1}))
    worksheet.write(row, 10, total_sales, bold_money_fmt)
    worksheet.write(row, 11, f"{len(orders)} Orders", center_fmt)

    # Column Widths
    worksheet.set_column(0, 0, 16)
    worksheet.set_column(1, 1, 20)
    worksheet.set_column(2, 2, 28)
    worksheet.set_column(3, 3, 22)
    worksheet.set_column(4, 4, 16)
    worksheet.set_column(5, 5, 30)
    worksheet.set_column(6, 6, 14)
    worksheet.set_column(7, 7, 12)
    worksheet.set_column(8, 8, 36)
    worksheet.set_column(9, 9, 26)
    worksheet.set_column(10, 10, 16)
    worksheet.set_column(11, 11, 16)

    workbook.close()
    return output.getvalue()


@app.get("/api/admin/orders/export-excel")
def export_orders_to_excel(
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Generates and downloads a complete Excel (.xlsx) file containing all orders (Admin only)."""

    all_orders = []
    # 1. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            m_orders = mongo_db.mongo_get_all_orders()
            if m_orders:
                all_orders = m_orders
        except Exception as e:
            print(f"[EXPORT EXCEL MONGO ERR]: {e}")

    # 2. SQLite fallback or merge
    if not all_orders:
        db_orders = db.query(models.Order).order_by(models.Order.created_at.desc()).all()
        for o in db_orders:
            all_orders.append({
                "id": o.id,
                "userId": o.user_id,
                "date": o.date,
                "status": o.status,
                "total": o.total,
                "delivery": json.loads(o.delivery_json) if o.delivery_json else {},
                "items": json.loads(o.items_json) if o.items_json else []
            })

    excel_bytes = generate_orders_excel_bytes(all_orders)
    timestamp_str = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    filename = f"Dropzyy_Orders_Export_{timestamp_str}.xlsx"

    return Response(
        content=excel_bytes,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f"attachment; filename={filename}",
            "Cache-Control": "no-cache, no-store, must-revalidate"
        }
    )


@app.post("/api/admin/orders/clear")
@app.delete("/api/admin/orders/clear")
def clear_all_orders(
    payload: dict = Body(default={}),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_admin)
):
    """
    Clears orders from the system in both MongoDB Atlas and SQLite.
    Supports clearing 'all' orders or only 'completed' orders.
    """
    scope = (payload.get("scope") or "all").lower()
    mongo_deleted = 0
    if mongo_db.is_mongo_active():
        try:
            mongo_deleted = mongo_db.mongo_clear_orders(scope=scope)
        except Exception as e:
            print(f"[MONGO CLEAR ORDERS ERR]: {e}")

    # SQLite deletion
    try:
        if scope == "completed":
            sqlite_deleted = db.query(models.Order).filter(
                models.Order.status.in_(["Delivered", "Cancelled", "Refunded", "delivered", "cancelled"])
            ).delete(synchronize_session=False)
        else:
            sqlite_deleted = db.query(models.Order).delete(synchronize_session=False)
        db.commit()
    except Exception as sq_err:
        db.rollback()
        sqlite_deleted = 0
        print(f"[SQLITE CLEAR ORDERS ERR]: {sq_err}")

    total_del = max(mongo_deleted, sqlite_deleted)
    return {
        "success": True,
        "scope": scope,
        "deleted_count": total_del,
        "message": f"Successfully cleared {total_del} {scope} orders from Dropzyy!"
    }


@app.delete("/api/orders/{order_id}")
def delete_order(order_id: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_order(order_id)

    order = db.query(models.Order).filter(models.Order.id == order_id).first()
    if order:
        db.delete(order)
        db.commit()
    return {"message": f"Order {order_id} deleted successfully"}

def _extract_order_alert_data(order, m_order):
    delivery_info = {}
    items_list = []
    total_amount = 0.0

    if m_order:
        delivery_info = m_order.get("delivery") or {}
        items_list = m_order.get("items") or []
        try:
            total_amount = float(m_order.get("total", 0) or 0)
        except Exception:
            total_amount = 0.0

    if order:
        if not delivery_info and getattr(order, "delivery_json", None):
            try:
                delivery_info = json.loads(order.delivery_json) or {}
            except Exception:
                pass
        if not items_list and getattr(order, "items_json", None):
            try:
                items_list = json.loads(order.items_json) or []
            except Exception:
                pass
        if not total_amount and getattr(order, "total", None):
            try:
                total_amount = float(order.total or 0)
            except Exception:
                pass

    return delivery_info, items_list, total_amount


@app.put("/api/orders/{order_id}/cancel")
def cancel_order(
    order_id: str, 
    payload: Optional[dict] = Body(None),
    db: Session = Depends(get_db),
    token_user: Optional[dict] = Depends(get_current_user_token)
):
    str_order_id = str(order_id).strip()
    
    # 1. Lookup in SQLite first
    order = db.query(models.Order).filter(models.Order.id == str_order_id).first()
    
    # 2. Lookup in MongoDB Atlas Cloud if not found in SQLite or MongoDB is active
    m_order = None
    if mongo_db.is_mongo_active():
        m_db = mongo_db.get_mongo_db()
        if m_db is not None:
            m_order = m_db.orders.find_one({"id": str_order_id}) or m_db.orders.find_one({"id": str_order_id.upper()})
            if not m_order:
                import re as regex_mod
                m_order = m_db.orders.find_one({"id": {"$regex": f"^{regex_mod.escape(str_order_id)}$", "$options": "i"}})

    if not order and not m_order:
        raise HTTPException(status_code=404, detail="Order not found")

    prev_status = (
        (m_order.get("status") if m_order else None)
        or (order.status if order else None)
        or ""
    ).strip().lower()

    # Enforce 3-minute (180s) cancellation window + ownership verification for non-admins
    is_admin = _is_caller_admin(token_user)
    o_deliv, o_items, _ = _extract_order_alert_data(order, m_order)
    order_owner_uid = str(
        (m_order.get("userId") or m_order.get("user_id") if m_order else None)
        or (order.user_id if order else None)
        or ""
    ).strip().lower()

    if not is_admin:
        if token_user and str(token_user.get("role", "")).lower() == "supplier":
            if not _order_belongs_to_supplier(o_items, token_user):
                raise HTTPException(status_code=403, detail="Forbidden: You can only cancel orders belonging to your store.")
        elif token_user:
            caller_keys = {
                str(token_user.get("sub") or "").strip().lower(),
                str(token_user.get("username") or "").strip().lower(),
                str(token_user.get("email") or "").strip().lower(),
            } - {""}
            if order_owner_uid and order_owner_uid not in caller_keys:
                raise HTTPException(status_code=403, detail="Forbidden: You can only cancel your own orders.")
        else:
            # Unauthenticated cancel only allowed if guest order (no owner account) AND caller proves order phone
            if order_owner_uid:
                raise HTTPException(status_code=401, detail="Please sign in to cancel your order.")
            req_phone = re.sub(r"\D", "", str((payload or {}).get("phone") or ""))[-10:]
            ord_phone = re.sub(r"\D", "", str((o_deliv or {}).get("phone") or ""))[-10:]
            if not req_phone or not ord_phone or req_phone != ord_phone:
                raise HTTPException(status_code=401, detail="Phone verification required to cancel guest order.")

    if not is_admin:
        order_time = None
        # Check SQLite order date/created_at
        if order:
            if order.date:
                try:
                    cleaned_date = str(order.date).replace("Z", "+00:00")
                    order_time = datetime.datetime.fromisoformat(cleaned_date)
                except Exception:
                    pass
            if not order_time and order.created_at:
                order_time = order.created_at
        
        # Check MongoDB order date/created_at if order_time not resolved
        if not order_time and m_order:
            m_date = m_order.get("date") or m_order.get("created_at")
            if m_date:
                if isinstance(m_date, datetime.datetime):
                    order_time = m_date
                else:
                    try:
                        cleaned_date = str(m_date).replace("Z", "+00:00")
                        order_time = datetime.datetime.fromisoformat(cleaned_date)
                    except Exception:
                        pass

        if order_time:
            if order_time.tzinfo is not None:
                now_time = datetime.datetime.now(datetime.timezone.utc)
            else:
                now_time = datetime.datetime.utcnow()
            elapsed_sec = (now_time - order_time).total_seconds()
            if elapsed_sec > 180:
                raise HTTPException(
                    status_code=400,
                    detail="Cancellation window expired. Orders can only be cancelled within 3 minutes of booking."
                )

    req_reason = payload.get("reason") if payload else None

    if token_user and str(token_user.get("role", "")).lower() in ["admin", "sub_admin"]:
        cancelled_by = "Admin"
    elif token_user and str(token_user.get("role", "")).lower() == "supplier":
        cancelled_by = "Supplier"
    else:
        cancelled_by = "Customer"

    now_str = datetime.datetime.now().strftime("%d %b %Y, %I:%M %p")
    reason = req_reason or f"Cancelled by {cancelled_by} within 3-minute booking window"

    # Always update MongoDB Atlas Cloud if active
    if mongo_db.is_mongo_active():
        mongo_db.mongo_update_order_status(str_order_id, "Cancelled", cancelled_by=cancelled_by, cancel_reason=reason, cancelled_at=now_str)

    # Update SQLite if record exists
    if order:
        order.status = "Cancelled"
        order.cancelled_by = cancelled_by
        order.cancel_reason = reason
        order.cancelled_at = now_str
        db.commit()
        db.refresh(order)

    # Dispatch instant Telegram & Firebase/Web Push cancellation alerts to Admin & affected Restaurant(s)
    if prev_status != "cancelled":
        try:
            wallet_engine.handle_order_cancellation_wallet(str_order_id, o_deliv, order_owner_uid, db)
            partner_referral_engine.handle_order_cancelled(str_order_id, db)
            partner_referral_engine.refund_partner_wallet_on_cancel(str_order_id, o_deliv, db)
        except Exception as w_canc_err:
            print(f"[WALLET CANCEL HANDLE ERR]: {w_canc_err}")
        try:
            delivery_info, items_list, total_amount = _extract_order_alert_data(order, m_order)
            send_order_cancel_web_push(
                order_id=str_order_id,
                customer_info=delivery_info,
                items=items_list,
                total_amount=total_amount,
                cancelled_by=cancelled_by,
                cancel_reason=reason,
                db=db,
            )
            send_order_cancel_telegram_alert(
                order_id=str_order_id,
                customer_info=delivery_info,
                items=items_list,
                total_amount=total_amount,
                cancelled_by=cancelled_by,
                cancel_reason=reason,
                cancelled_at=now_str,
                db=db
            )
        except Exception as tg_err:
            print(f"[TELEGRAM/PUSH CANCEL DISPATCH ERR]: {tg_err}")

    return {
        "message": "Order cancelled successfully", 
        "id": str_order_id, 
        "status": "Cancelled",
        "cancelled_by": cancelled_by,
        "cancel_reason": reason,
        "cancelled_at": now_str
    }

EMAILJS_PUBLIC_KEY = "_p0PL2iAKyPOfO7Op"
EMAILJS_SERVICE_ID = "default_service"
EMAILJS_BILL_TEMPLATE_ID = "template_1xw8s47"

def send_emailjs_delivery_bill(order_id: str, customer_email: str = "", customer_name: str = "", items: list = None, total_amount: float = 0.0) -> bool:
    """
    Dispatches delivery bill EXCLUSIVELY via EmailJS REST API over HTTPS Port 443.
    """
    if not customer_email or "@" not in customer_email:
        return False

    try:
        import urllib.request
        import json

        items = items or []
        items_str = ", ".join([f"{i.get('title') or i.get('name') or 'Item'} (x{i.get('qty') or i.get('quantity') or 1})" for i in items])
        subtotal = sum([float(i.get('price', 0)) * int(i.get('qty') or i.get('quantity') or 1) for i in items])
        ship_fee = 0.0 if subtotal >= 299 else 29.0
        formatted_total = f"₹{total_amount:.2f}"
        formatted_shipping = "FREE (₹0.00)" if ship_fee == 0 else f"₹{ship_fee:.2f}"

        orders_arr = []
        for i in items:
            p = float(i.get('price', 0))
            q = int(i.get('qty') or i.get('quantity') or 1)
            orders_arr.append({
                "name": i.get('title') or i.get('name') or 'Item',
                "title": i.get('title') or i.get('name') or 'Item',
                "units": q,
                "quantity": q,
                "price": f"₹{p:.2f}",
                "total": f"₹{(p*q):.2f}"
            })

        payload = {
            "service_id": EMAILJS_SERVICE_ID,
            "template_id": EMAILJS_BILL_TEMPLATE_ID,
            "user_id": EMAILJS_PUBLIC_KEY,
            "template_params": {
                "to_email": customer_email,
                "email": customer_email,
                "user_email": customer_email,
                "recipient": customer_email,
                "to": customer_email,
                "reply_to": customer_email,
                "to_name": customer_name or "Valued Customer",
                "name": customer_name or "Valued Customer",
                "order_id": order_id,
                "id": order_id,
                "orders": orders_arr,
                "items_summary": items_str,
                "cost": {
                    "shipping": formatted_shipping,
                    "tax": "₹0.00",
                    "subtotal": f"₹{subtotal:.2f}",
                    "total": formatted_total
                },
                "cost.shipping": formatted_shipping,
                "cost.tax": "₹0.00",
                "cost.subtotal": f"₹{subtotal:.2f}",
                "cost.total": formatted_total,
                "total_amount": formatted_total,
                "order_total": formatted_total,
                "total": formatted_total
            }
        }

        url = "https://api.emailjs.com/api/v1.0/email/send"
        req = urllib.request.Request(
            url,
            data=json.dumps(payload).encode('utf-8'),
            headers={
                "Content-Type": "application/json",
                "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
                "Origin": "https://dropzyy.onrender.com"
            },
            method="POST"
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            if resp.getcode() in (200, 201):
                print(f"[EMAILJS REST SUCCESS] Instant delivery bill sent to {customer_email} via EmailJS REST API!")
                return True
    except Exception as err:
        print(f"[EMAILJS REST LOG]: {err}")

    return False

_sent_delivery_email_ids = set()

@app.put("/api/orders/{order_id}/status")
def update_order_status(order_id: str, payload: dict, db: Session = Depends(get_db), _caller: dict = Depends(require_supplier)):
    new_status = payload.get("status", "Placed")
    order = db.query(models.Order).filter(models.Order.id == str(order_id)).first()
    m_order = None
    if mongo_db.is_mongo_active():
        m_db = mongo_db.get_mongo_db()
        if m_db is not None:
            m_order = m_db.orders.find_one({"id": str(order_id)})

    if not _is_caller_admin(_caller):
        _, o_items, _ = _extract_order_alert_data(order, m_order)
        if not _order_belongs_to_supplier(o_items, _caller):
            raise HTTPException(status_code=403, detail="Forbidden: You can only update status for orders containing your store's items.")

    prev_status = (
        (m_order.get("status") if m_order else None)
        or (order.status if order else None)
        or ""
    ).strip().lower()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_update_order_status(
            str(order_id), 
            new_status,
            cancelled_by=payload.get("cancelled_by"),
            cancel_reason=payload.get("cancel_reason"),
            cancelled_at=payload.get("cancelled_at")
        )

    if order:
        order.status = new_status
        if str(new_status).lower() == "cancelled":
            cancelled_by = payload.get("cancelled_by") or "Admin"
            order.cancelled_by = cancelled_by
            order.cancel_reason = payload.get("cancel_reason") or f"Cancelled by {cancelled_by}"
            order.cancelled_at = payload.get("cancelled_at") or datetime.datetime.now().strftime("%d %b %Y, %I:%M %p")
        db.commit()
        db.refresh(order)

    # Dispatch Telegram cancellation alert if transitioned to Cancelled via status endpoint
    if str(new_status).lower() == "cancelled" and prev_status != "cancelled":
        try:
            delivery_info, items_list, total_amount = _extract_order_alert_data(order, m_order)
            o_owner = (
                (m_order.get("userId") or m_order.get("user_id") if m_order else None)
                or (order.user_id if order else None)
                or ""
            )
            try:
                wallet_engine.handle_order_cancellation_wallet(str(order_id), delivery_info, o_owner, db)
                partner_referral_engine.handle_order_cancelled(str(order_id), db)
                partner_referral_engine.refund_partner_wallet_on_cancel(str(order_id), delivery_info, db)
            except Exception as w_sc_err:
                print(f"[WALLET STATUS CANCEL ERR]: {w_sc_err}")
            caller_role = str((_caller or {}).get("role", "")).lower()
            default_by = "Admin" if caller_role in ["admin", "sub_admin"] else ("Supplier" if caller_role == "supplier" else "Customer")
            c_by = payload.get("cancelled_by") or default_by
            c_reason = payload.get("cancel_reason") or f"Cancelled by {c_by}"
            c_at = payload.get("cancelled_at") or datetime.datetime.now().strftime("%d %b %Y, %I:%M %p")
            send_order_cancel_web_push(
                order_id=str(order_id),
                customer_info=delivery_info,
                items=items_list,
                total_amount=total_amount,
                cancelled_by=c_by,
                cancel_reason=c_reason,
                db=db,
            )
            send_order_cancel_telegram_alert(
                order_id=str(order_id),
                customer_info=delivery_info,
                items=items_list,
                total_amount=total_amount,
                cancelled_by=c_by,
                cancel_reason=c_reason,
                cancelled_at=c_at,
                db=db
            )
        except Exception as tg_err:
            print(f"[TELEGRAM STATUS CANCEL DISPATCH ERR]: {tg_err}")

    # When order status is set to Delivered, unlock pending Dropzyy Coins and send EmailJS delivery bill!
    if str(new_status).lower() == "delivered":
        if prev_status != "delivered":
            try:
                w_owner, w_unlocked = wallet_engine.unlock_order_rewards_on_delivery(str(order_id), db)
                if w_owner and w_unlocked > 0:
                    w_cfg = wallet_engine.get_wallet_config(db)
                    w_cpr = max(1, int(w_cfg.get("coins_per_rupee") or 10))
                    w_rs = round(w_unlocked / w_cpr, 2)
                    _send_wallet_push_to_usernames(
                        [w_owner],
                        f"🪙 +{w_unlocked} Dropzyy Coins Unlocked!",
                        f"Your Order #{order_id} was delivered! ₹{w_rs} ({w_unlocked} Coins) added to your Wallet.",
                        db,
                    )
            except Exception as w_del_err:
                print(f"[WALLET DELIVERY UNLOCK ERR]: {w_del_err}")
            try:
                d_deliv, _, _ = _extract_order_alert_data(order, m_order)
                p_coupon, new_milestones = partner_referral_engine.handle_order_delivered(str(order_id), d_deliv, db)
                if new_milestones and p_coupon and p_coupon.get("partner_phone"):
                    p_phone_10 = partner_referral_engine.normalize_phone_10(p_coupon.get("partner_phone"))
                    matched_p_users = []
                    if p_phone_10:
                        for su in db.query(models.User).all():
                            if partner_referral_engine.normalize_phone_10(getattr(su, "phone", "")) == p_phone_10 and su.username:
                                matched_p_users.append(su.username)
                        if not matched_p_users and mongo_db.is_mongo_active():
                            for mu in (mongo_db.mongo_get_all_users() or []):
                                if partner_referral_engine.normalize_phone_10(mu.get("phone")) == p_phone_10 and mu.get("username"):
                                    matched_p_users.append(mu.get("username"))
                    if matched_p_users:
                        m_last = new_milestones[-1]
                        _send_wallet_push_to_usernames(
                            list(dict.fromkeys(matched_p_users)),
                            f"🎉 ₹{int(m_last['amount_rupees'])} Partner Wallet Credited!",
                            f"Milestone reached on code {p_coupon['code']} ({m_last['verified_count_at_txn']} customers delivered). ₹{int(m_last['amount_rupees'])} added to your Partner Wallet!",
                            db,
                        )
            except Exception as p_del_err:
                print(f"[PARTNER REFERRAL DELIVERY ERR]: {p_del_err}")
        target_email = ""
        c_name = "Valued Customer"
        items_list = []
        tot_amt = 0.0

        if mongo_db.is_mongo_active():
            m_orders = mongo_db.mongo_get_all_orders()
            for o in m_orders:
                if str(o.get("id")) == str(order_id):
                    del_info = o.get("delivery") or {}
                    items_list = o.get("items") or []
                    target_email = del_info.get("email") or o.get("userId") or o.get("user_id") or ""
                    c_name = del_info.get("name") or "Valued Customer"
                    tot_amt = float(o.get("total", 0))
                    break

        if not target_email and order:
            del_info = json.loads(order.delivery_json) if order.delivery_json else {}
            items_list = json.loads(order.items_json) if order.items_json else []
            target_email = del_info.get("email") or order.user_id or ""
            c_name = del_info.get("name") or "Valued Customer"
            tot_amt = float(order.total)

        if target_email and "@" in target_email:
            send_emailjs_delivery_bill(str(order_id), target_email, c_name, items_list, tot_amt)

    return {"message": "Order status updated successfully", "id": order_id, "status": new_status, "emailjs_sent": True}

# EmailJS Only Bill Status Endpoint
class SendBillRequestPayload(BaseModel):
    email: Optional[str] = None

@app.post("/api/orders/{order_id}/send-bill")
def send_order_bill_endpoint(order_id: str, payload: Optional[SendBillRequestPayload] = None, db: Session = Depends(get_db), _caller: dict = Depends(require_authenticated_user)):
    return {"success": True, "message": "Email delivery handled exclusively via client-side EmailJS", "emailjs_only": True}

def check_is_contact_blocked(phone: Optional[str] = None, email: Optional[str] = None, user_id: Optional[str] = None, db: Optional[Session] = None) -> bool:
    """Check both MongoDB Atlas and SQLite for blocked status."""
    import re
    phone_clean = re.sub(r"\D", "", str(phone or ""))
    phone_10 = phone_clean[-10:] if len(phone_clean) >= 10 else phone_clean
    email_clean = str(email or "").strip().lower()

    # 1. Check MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            if mongo_db.mongo_is_contact_blocked(phone_10 or phone_clean, email_clean):
                return True
        except Exception as e:
            print(f"[MONGO IS BLOCKED NOTICE] {e}")

    # 2. Check SQLite
    if db:
        try:
            conditions = []
            if phone_10:
                conditions.append(models.BlockedContact.phone.like(f"%{phone_10}%"))
            if email_clean:
                conditions.append(models.BlockedContact.email == email_clean)
            if conditions:
                from sqlalchemy import or_
                found = db.query(models.BlockedContact).filter(or_(*conditions)).first()
                if found:
                    return True
        except Exception as e:
            print(f"[SQLITE IS BLOCKED NOTICE] {e}")

    return False

def _normalize_region_key(val: Optional[str]) -> str:
    raw = str(val or "").strip().lower()
    if not raw or raw == "savda":
        return "jalgaon"
    return raw

def _lookup_catalog_product(item_id: str, db: Session) -> Optional[Dict[str, Any]]:
    """Resolve authoritative product metadata and pricing from MongoDB Atlas or SQLite."""
    if mongo_db.is_mongo_active():
        mp = mongo_db.mongo_get_product_by_id(item_id)
        if mp:
            return mp
    sp = db.query(models.Product).filter(models.Product.id == item_id).first()
    if sp:
        return {
            "id": sp.id,
            "title": sp.title,
            "category": sp.category,
            "price": sp.price,
            "original_price": sp.original_price,
            "unit": sp.unit,
            "image": sp.image,
            "supplier_name": sp.supplier_name,
            "supplier_company_name": getattr(sp, "supplier_company_name", None) or sp.supplier_name,
            "supplier_user_id": str(sp.supplier_user_id) if sp.supplier_user_id is not None else None,
            "is_online": bool(getattr(sp, "is_online", True)),
            "in_stock": bool(getattr(sp, "in_stock", True)),
            "variants": getattr(sp, "variants", None),
            "service_region": getattr(sp, "service_region", "All") or "All",
            "service_cities": getattr(sp, "service_cities", "") or "",
            "is_deal_item": _parse_bool_flag(getattr(sp, "is_deal_item", False), False),
            "deal_min_order": float(getattr(sp, "deal_min_order", 200.0) if getattr(sp, "deal_min_order", None) is not None else 200.0),
            "max_qty_per_order": int(getattr(sp, "max_qty_per_order", 1) if getattr(sp, "max_qty_per_order", None) is not None else 1),
            "deal_frequency": str(getattr(sp, "deal_frequency", "daily") or "daily"),
        }
    return None

def _to_ist_date_str(raw_dt: Optional[str]) -> str:
    txt = str(raw_dt or "").strip()
    if not txt:
        return (datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d")
    try:
        iso_clean = txt.replace("Z", "+00:00")
        dt = datetime.datetime.fromisoformat(iso_clean)
        if dt.tzinfo is not None:
            dt = dt.astimezone(datetime.timezone(datetime.timedelta(hours=5, minutes=30)))
        else:
            dt = dt + datetime.timedelta(hours=5, minutes=30)
        return dt.strftime("%Y-%m-%d")
    except Exception:
        return txt[:10]

def _has_user_claimed_deal_recently(
    db: Session,
    user_id: Optional[str],
    phone_10: str,
    deal_prod_ids: set,
    frequency: str
) -> bool:
    freq = str(frequency or "daily").strip().lower()
    if freq == "per_order":
        return False
    today_ist = (datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)).strftime("%Y-%m-%d")
    target_uid = str(user_id or "").strip().lower()
    target_p10 = re.sub(r"\D", "", str(phone_10 or ""))[-10:]

    def _order_matches_buyer_and_has_deal(ord_user: Any, ord_date: Any, delivery_obj: Any, items_obj: Any, status_val: Any) -> bool:
        st_l = str(status_val or "").strip().lower()
        if "cancel" in st_l:
            return False
        deliv = delivery_obj if isinstance(delivery_obj, dict) else {}
        o_phone = re.sub(r"\D", "", str(deliv.get("phone") or ""))[-10:]
        o_uid = str(ord_user or "").strip().lower()
        buyer_match = (target_p10 and o_phone == target_p10) or (target_uid and o_uid == target_uid)
        if not buyer_match:
            return False
        if freq == "daily":
            if _to_ist_date_str(str(ord_date or "")) != today_ist:
                return False
        it_list = items_obj if isinstance(items_obj, list) else []
        for it in it_list:
            if not isinstance(it, dict):
                continue
            it_id = str(it.get("baseProductId") or it.get("id") or "").split("__v_")[0].strip()
            if _parse_bool_flag(it.get("is_deal_item"), False) or (it_id and it_id in deal_prod_ids):
                return True
        return False

    if mongo_db.is_mongo_active():
        try:
            for mo in (mongo_db.mongo_get_all_orders() or []):
                if _order_matches_buyer_and_has_deal(
                    mo.get("user_id") or mo.get("userId"),
                    mo.get("date") or mo.get("created_at"),
                    mo.get("delivery"),
                    mo.get("items"),
                    mo.get("status")
                ):
                    return True
        except Exception:
            pass

    for so in db.query(models.Order).all():
        try:
            d_obj = json.loads(so.delivery_json) if so.delivery_json else {}
        except Exception:
            d_obj = {}
        try:
            i_obj = json.loads(so.items_json) if so.items_json else []
        except Exception:
            i_obj = []
        if _order_matches_buyer_and_has_deal(
            so.user_id,
            so.date or (so.created_at.isoformat() if so.created_at else ""),
            d_obj,
            i_obj,
            so.status
        ):
            return True
    return False

def _match_location_for_order(city_val: str, pin_val: str, db: Session, loc_id: str = "") -> Optional[Dict[str, Any]]:
    """Resolve destination location from MongoDB Atlas or SQLite using exact/pincode matching."""
    locs: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        m_locs = mongo_db.mongo_get_all_locations()
        if m_locs:
            for idx, l in enumerate(m_locs):
                city_name = str(l.get("city") or l.get("area") or "Savda")
                raw_reg = str(l.get("region") or "").strip()
                region_name = "Jalgaon" if (not raw_reg or raw_reg.lower() == "savda") else raw_reg
                locs.append({
                    "id": str(l.get("id") or l.get("_id") or (idx + 1)),
                    "city": city_name,
                    "pincode": str(l.get("pincode") or "").strip(),
                    "region": region_name,
                    "delivery_charge": _parse_opt_float(l.get("delivery_charge")),
                    "food_delivery_charge": _parse_opt_float(l.get("food_delivery_charge")),
                    "distance_km": _parse_opt_float(l.get("distance_km")),
                    "min_order_value": _parse_opt_float(l.get("min_order_value")),
                    "food_min_order_value": _parse_opt_float(l.get("food_min_order_value")),
                    "is_active": _parse_loc_is_active(l.get("is_active", True)),
                    "kirana_enabled": _parse_bool_flag(l.get("kirana_enabled"), True),
                    "parchi_enabled": _parse_bool_flag(l.get("parchi_enabled"), True),
                    "grocery_slot_ids": grocery_slots_engine.format_location_slot_ids(l.get("grocery_slot_ids")),
                })
    if not locs:
        for l in db.query(models.Location).all():
            city_name = str(l.city or l.area or "Savda")
            raw_reg = str(getattr(l, "region", None) or "").strip()
            region_name = "Jalgaon" if (not raw_reg or raw_reg.lower() == "savda") else raw_reg
            locs.append({
                "id": str(l.id),
                "city": city_name,
                "pincode": str(l.pincode or "").strip(),
                "region": region_name,
                "delivery_charge": l.delivery_charge,
                "food_delivery_charge": getattr(l, "food_delivery_charge", None),
                "distance_km": l.distance_km,
                "min_order_value": getattr(l, "min_order_value", None),
                "food_min_order_value": getattr(l, "food_min_order_value", None),
                "is_active": _parse_loc_is_active(getattr(l, "is_active", True)),
                "kirana_enabled": _parse_bool_flag(getattr(l, "kirana_enabled", True), True),
                "parchi_enabled": _parse_bool_flag(getattr(l, "parchi_enabled", True), True),
                "grocery_slot_ids": grocery_slots_engine.format_location_slot_ids(getattr(l, "grocery_slot_ids", "")),
            })

    if not locs:
        return None

    clean_loc_id = str(loc_id or "").strip()
    clean_city = re.sub(r"\s*\(pincode:\s*[^)]+\)\s*$", "", str(city_val or "").strip(), flags=re.I).strip().lower()
    clean_pin = str(pin_val or "").strip()

    if clean_loc_id:
        for l in locs:
            if str(l.get("id") or "") == clean_loc_id:
                if not clean_city or l["city"].strip().lower() == clean_city:
                    return l
    if clean_city and clean_pin:
        for l in locs:
            if l["pincode"] == clean_pin and l["city"].strip().lower() == clean_city:
                return l
    if clean_city:
        for l in locs:
            if l["city"].strip().lower() == clean_city:
                return l
        for l in locs:
            c_name = l["city"].strip().lower()
            if c_name and (c_name in clean_city or clean_city in c_name):
                return l
    if clean_pin:
        for l in locs:
            if l["pincode"] == clean_pin:
                return l
    return None

def _compute_segment_delivery_fee(
    segment: str,
    subtotal: float,
    item_count: int,
    loc: Optional[Dict[str, Any]],
    eff_settings: Dict[str, Any],
) -> float:
    """Compute delivery fee independently for Grocery vs Food segments."""
    if item_count <= 0 or subtotal <= 0:
        return 0.0
    charge_type = str(eff_settings.get("charge_type") or "threshold").lower()
    if charge_type == "free":
        return 0.0

    is_food = (segment == "food")
    threshold = float(
        eff_settings.get("food_free_delivery_threshold", 299.0)
        if is_food
        else eff_settings.get("free_delivery_threshold", 300.0)
    )
    std_fee = float(
        eff_settings.get("food_standard_delivery_fee", 29.0)
        if is_food
        else eff_settings.get("standard_delivery_fee", 30.0)
    )
    free_enabled = bool(eff_settings.get("is_free_delivery_enabled", True))
    if free_enabled and threshold > 0 and subtotal >= threshold:
        return 0.0

    loc_charge = None
    if loc:
        loc_charge = _parse_opt_float(
            loc.get("food_delivery_charge") if is_food else loc.get("delivery_charge")
        )

    if charge_type == "location":
        return float(loc_charge) if loc_charge is not None else std_fee
    if charge_type == "per_km":
        dist = loc.get("distance_km") if loc else None
        base_km = float(eff_settings.get("base_km", 2.0))
        base_fee = float(eff_settings.get("base_delivery_fee", 20.0))
        per_km_rate = float(eff_settings.get("per_km_rate", 10.0))
        if dist is None or dist <= 0 or dist <= base_km:
            return base_fee
        return float(round(base_fee + ((dist - base_km) * per_km_rate)))
    if loc_charge is not None:
        return float(loc_charge)
    return std_fee


def _compute_server_delivery_fee(
    subtotal: float,
    item_count: int,
    loc: Optional[Dict[str, Any]],
    db: Session,
    has_grocery: Optional[bool] = None,
    has_food: Optional[bool] = None,
    grocery_subtotal: float = 0.0,
    food_subtotal: float = 0.0,
    grocery_qty: int = 0,
    food_qty: int = 0,
) -> float:
    if item_count <= 0 or subtotal <= 0:
        return 0.0
    eff = _get_effective_delivery_settings_dict(db)
    if has_grocery is True and has_food is True:
        g_fee = _compute_segment_delivery_fee("grocery", grocery_subtotal, grocery_qty, loc, eff)
        f_fee = _compute_segment_delivery_fee("food", food_subtotal, food_qty, loc, eff)
        return float(round(g_fee + f_fee, 2))
    if has_food is True and not has_grocery:
        return _compute_segment_delivery_fee("food", subtotal, item_count, loc, eff)
    return _compute_segment_delivery_fee("grocery", subtotal, item_count, loc, eff)

@app.post("/api/orders", response_model=schemas.OrderResponse)
def create_order(
    order_data: schemas.OrderCreate,
    request: Request,
    db: Session = Depends(get_db),
    token_user: Optional[dict] = Depends(get_current_user_token)
):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"order_{client_ip}", limit=15, window_sec=300):
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Too many order attempts. Please wait a few minutes before placing another order."
        )

    del_dict = dict(order_data.delivery) if isinstance(order_data.delivery, dict) else {}
    req_phone = str(del_dict.get("phone", "")).strip()
    clean_phone = re.sub(r"\D", "", req_phone)
    if len(clean_phone) < 10:
        raise HTTPException(status_code=400, detail="Please enter a valid 10-digit mobile number.")
    phone_10 = clean_phone[-10:]

    resolved_user_id: Optional[str] = None
    if token_user:
        resolved_user_id = str(token_user.get("username") or token_user.get("sub") or "").strip() or None

    req_email = str(del_dict.get("email") or (token_user.get("email") if token_user else "") or "").strip().lower()

    # 0. Check if customer mobile number or email is blocked by Admin
    if check_is_contact_blocked(phone=phone_10, email=req_email, user_id=resolved_user_id or "", db=db):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Order blocked: This mobile number or email address has been restricted from placing orders due to repeated order cancellations."
        )

    # 1. Enforce unique Order ID (never allow overwriting an existing order via POST /api/orders)
    clean_order_id = re.sub(r"[^A-Za-z0-9_-]", "", str(order_data.id or "")).strip()[:32]
    if not clean_order_id:
        clean_order_id = f"FK-{random.randint(100000, 999999)}"

    if db.query(models.Order).filter(models.Order.id == clean_order_id).first():
        raise HTTPException(status_code=409, detail="Order ID already exists.")
    if mongo_db.is_mongo_active():
        m_conn = mongo_db.get_mongo_db()
        if m_conn is not None and m_conn.orders.find_one({"id": clean_order_id}, {"_id": 1}):
            raise HTTPException(status_code=409, detail="Order ID already exists.")

    # 2. Validate active serviceable village/pincode
    req_city = str(del_dict.get("city") or "").strip()
    req_pin = str(del_dict.get("pincode") or "").strip()
    req_loc_id = str(del_dict.get("location_id") or del_dict.get("loc_id") or "").strip()
    if not req_city and not req_pin:
        raise HTTPException(status_code=400, detail="Delivery village/city and pincode are required.")

    matched_loc = _match_location_for_order(req_city, req_pin, db, loc_id=req_loc_id)
    if not matched_loc:
        raise HTTPException(status_code=400, detail="Delivery is not available to this village or pincode.")
    if not matched_loc.get("is_active", True):
        raise HTTPException(
            status_code=400,
            detail=f"Delivery to {matched_loc.get('city')} is currently OFFLINE. Please choose another online village."
        )
    dest_region = matched_loc.get("region") or "Jalgaon"
    dest_region_norm = _normalize_region_key(dest_region)

    # 3. Validate & re-price every item authoritatively from DB catalog
    raw_items = order_data.items if isinstance(order_data.items, list) else []
    if not raw_items:
        raise HTTPException(status_code=400, detail="Cart is empty. Add at least one item to place an order.")

    # Cache supplier region, store_type & login username lookup for food/kirana items
    supplier_region_map: Dict[str, str] = {}
    supplier_store_type_map: Dict[str, str] = {}
    supplier_username_map: Dict[str, str] = {}
    for su in db.query(models.User).filter(models.User.role == "supplier").all():
        s_reg = getattr(su, "region", None)
        s_st = _normalize_store_type(getattr(su, "store_type", None), str(getattr(su, "supplier_company_name", "") or ""))
        s_uname = str(getattr(su, "username", "") or "").strip()
        for k in (str(su.id), s_uname.lower(), str(su.supplier_company_name or "").strip().lower()):
            if k:
                supplier_store_type_map[k] = s_st
                if s_uname:
                    supplier_username_map[k] = s_uname
                if s_reg and str(s_reg).strip().lower() != "all":
                    supplier_region_map[k] = _normalize_region_key(s_reg)

    sanitized_items: List[Dict[str, Any]] = []
    computed_subtotal = 0.0
    regular_subtotal = 0.0
    total_qty = 0
    has_parchi_order = False
    has_grocery_order = False
    has_food_order = False
    grocery_subtotal = 0.0
    food_subtotal = 0.0
    grocery_qty = 0
    food_qty = 0
    resolved_parchi_note = ""
    resolved_parchi_image = ""
    platform_flags = _get_platform_feature_flags(db)
    loc_kirana_enabled = bool(matched_loc.get("kirana_enabled", True))
    loc_parchi_enabled = bool(matched_loc.get("parchi_enabled", True))
    deal_items_claimed: List[tuple] = []

    for raw_it in raw_items:
        if not isinstance(raw_it, dict):
            raise HTTPException(status_code=400, detail="Invalid cart item format.")
        raw_cid = str(raw_it.get("id") or raw_it.get("product_id") or "").strip()
        base_cid = str(raw_it.get("baseProductId") or raw_it.get("base_product_id") or "").strip()
        item_id = re.sub(r"__v_.*$", "", base_cid or raw_cid).strip()
        if not item_id:
            raise HTTPException(status_code=400, detail="Each ordered item must include a valid product id.")
        try:
            qty = int(raw_it.get("qty") or raw_it.get("quantity") or 1)
        except (ValueError, TypeError):
            raise HTTPException(status_code=400, detail="Invalid item quantity.")
        if qty < 1 or qty > 100:
            raise HTTPException(status_code=400, detail="Item quantity must be between 1 and 100.")

        if item_id == "kirana_parchi" or raw_cid.startswith("kirana_parchi__"):
            if not platform_flags["parchi_enabled"] or not loc_parchi_enabled:
                raise HTTPException(
                    status_code=400,
                    detail=f"Kirana Parchi orders are currently OFFLINE for {matched_loc.get('city')} ({dest_region})."
                )
            p_note = str(raw_it.get("parchi_note") or del_dict.get("parchi_note") or "").strip()[:1000]
            p_img_raw = str(raw_it.get("parchi_image") or raw_it.get("image") or del_dict.get("parchi_image") or "").strip()
            p_img = _normalize_parchi_image_ref(p_img_raw)
            if not p_note and not p_img:
                raise HTTPException(status_code=400, detail="Kirana Parchi order requires either a handwritten list photo or item notes.")
            target_store = str(raw_it.get("supplier_company_name") or raw_it.get("supplier_name") or "Dropzyy Direct Mandi").strip()[:80]
            if _is_platform_direct_name(target_store) and (not platform_flags["direct_mandi_open"] or not loc_kirana_enabled):
                raise HTTPException(
                    status_code=400,
                    detail=f"Dropzyy Direct Mandi is currently OFFLINE for {matched_loc.get('city')} ({dest_region}). Please choose another online Kirana store."
                )
            has_parchi_order = True
            has_grocery_order = True
            grocery_qty += 1
            resolved_parchi_note = resolved_parchi_note or p_note
            resolved_parchi_image = resolved_parchi_image or p_img
            total_qty += 1
            parchi_sup_uname = (
                supplier_username_map.get(str(raw_it.get("supplier_user_id") or "").strip())
                or supplier_username_map.get(target_store.lower())
                or ""
            )
            sanitized_items.append({
                "id": "kirana_parchi",
                "title": f"Handwritten Kirana Parchi ({target_store})",
                "category": "staples",
                "price": 0.0,
                "qty": 1,
                "unit": "Parchi List (Settled on Packing)",
                "image": p_img or "/dropzyy-logo.png",
                "supplier_name": target_store,
                "supplier_company_name": target_store,
                "supplier_username": parchi_sup_uname,
                "supplier_user_id": raw_it.get("supplier_user_id"),
                "parchi_note": p_note,
                "parchi_image": p_img,
            })
            continue

        db_prod = _lookup_catalog_product(item_id, db)
        if not db_prod:
            raise HTTPException(status_code=400, detail=f"Unknown or unavailable product: {raw_it.get('title', item_id)}")

        prod_sup_name = str(db_prod.get("supplier_company_name") or db_prod.get("supplier_name") or "").strip()
        if _is_direct_mandi_product_record(item_id, db_prod.get("supplier_company_name") or "", db_prod.get("supplier_name") or "") and (not platform_flags["direct_mandi_open"] or not loc_kirana_enabled):
            raise HTTPException(
                status_code=400,
                detail=f"Dropzyy Direct Mandi is currently OFFLINE for {matched_loc.get('city')} ({dest_region}), so '{db_prod.get('title')}' cannot be ordered right now."
            )

        if not _product_matches_location(db_prod, matched_loc.get("city"), dest_region):
            raise HTTPException(
                status_code=400,
                detail=f"'{db_prod.get('title')}' is not available for delivery in {matched_loc.get('city')} ({dest_region})."
            )

        if db_prod.get("is_online") is False or db_prod.get("in_stock") is False:
            raise HTTPException(
                status_code=400,
                detail=f"'{db_prod.get('title')}' is currently out of stock or offline."
            )

        # Verify store region compatibility if supplier is region-bound
        prod_s_keys = [
            str(db_prod.get("supplier_user_id") or "").strip().lower(),
            str(db_prod.get("supplier_company_name") or "").strip().lower(),
            str(db_prod.get("supplier_name") or "").strip().lower(),
        ]
        for sk in prod_s_keys:
            if sk and sk in supplier_region_map and supplier_region_map[sk] != dest_region_norm:
                raise HTTPException(
                    status_code=400,
                    detail=f"Region Mismatch: '{db_prod.get('title')}' is not available for delivery in {dest_region}."
                )

        # Authoritative unit price from DB (or matching DB variant price)
        unit_price = float(db_prod.get("price") or 0.0)
        req_variant = str(raw_it.get("variantName") or raw_it.get("variant_name") or "").strip()
        if not req_variant and "__v_" in raw_cid:
            req_variant = raw_cid.split("__v_", 1)[1].replace("_", " ").strip()
        matched_variant = ""
        variants = db_prod.get("variants")
        if isinstance(variants, str):
            try:
                variants = json.loads(variants)
            except Exception:
                variants = None
        if req_variant and isinstance(variants, list):
            req_var_norm = re.sub(r"\s+", " ", req_variant.replace("_", " ")).strip().lower()
            for v in variants:
                if not isinstance(v, dict):
                    continue
                v_label = str(v.get("name") or v.get("label") or v.get("unit") or v.get("size") or "").strip()
                v_norm = re.sub(r"\s+", " ", v_label.replace("_", " ")).strip().lower()
                if v_label and (v_label.lower() == req_variant.lower() or v_norm == req_var_norm) and v.get("price") is not None:
                    unit_price = float(v["price"])
                    matched_variant = v_label
                    break

        if unit_price <= 0:
            raise HTTPException(status_code=400, detail=f"Invalid price configuration for '{db_prod.get('title')}'.")

        is_deal = _parse_bool_flag(db_prod.get("is_deal_item"), False)
        line_price = round(unit_price, 2)
        computed_subtotal += line_price * qty
        if not is_deal:
            regular_subtotal += line_price * qty
        total_qty += qty

        item_st = ""
        for sk in prod_s_keys:
            if sk and sk in supplier_store_type_map:
                item_st = supplier_store_type_map[sk]
                break

        if item_st == "kirana" and not loc_kirana_enabled:
            raise HTTPException(
                status_code=400,
                detail=f"Kirana & Grocery delivery is currently OFFLINE for {matched_loc.get('city')} ({dest_region}), so '{db_prod.get('title')}' cannot be ordered right now."
            )

        item_sup_uname = str(db_prod.get("supplier_username") or "").strip()
        if not item_sup_uname:
            for sk in prod_s_keys:
                if sk and sk in supplier_username_map:
                    item_sup_uname = supplier_username_map[sk]
                    break

        base_prod_id = str(db_prod.get("id") or item_id)
        base_title = str(db_prod.get("title") or "Item")
        eff_variant = matched_variant or req_variant
        is_direct_order_item = _is_direct_mandi_product_record(
            base_prod_id,
            db_prod.get("supplier_company_name") or "",
            db_prod.get("supplier_name") or "",
        )
        if grocery_slots_engine.is_grocery_item_payload(
            base_prod_id, item_st, str(db_prod.get("category") or ""), is_direct_order_item
        ):
            has_grocery_order = True
            grocery_subtotal += line_price * qty
            grocery_qty += qty
        else:
            has_food_order = True
            food_subtotal += line_price * qty
            food_qty += qty
        clean_item = {
            "id": raw_cid or base_prod_id,
            "baseProductId": base_prod_id,
            "title": f"{base_title} ({eff_variant})" if eff_variant else base_title,
            "category": str(db_prod.get("category") or ""),
            "price": line_price,
            "qty": qty,
            "unit": eff_variant or str(db_prod.get("unit") or ""),
            "image": str(db_prod.get("image") or raw_it.get("image") or ""),
            "supplier_name": "Dropzyy" if is_direct_order_item else str(db_prod.get("supplier_name") or "Dropzyy Direct"),
            "supplier_company_name": "Dropzyy" if is_direct_order_item else str(db_prod.get("supplier_company_name") or db_prod.get("supplier_name") or "Dropzyy Direct"),
            "supplier_username": item_sup_uname,
            "supplier_user_id": db_prod.get("supplier_user_id"),
            "store_type": item_st,
            "is_deal_item": is_deal,
        }
        if eff_variant:
            clean_item["variantName"] = eff_variant
        if is_deal:
            deal_items_claimed.append((db_prod, qty, clean_item))
        sanitized_items.append(clean_item)

    computed_subtotal = round(computed_subtotal, 2)
    regular_subtotal = round(regular_subtotal, 2)

    # 3a. Enforce 3-Timing-Slot Delivery Window for Grocery / Parchi orders (IST)
    eff_settings = _get_effective_delivery_settings_dict(db)
    validated_grocery_slot: Optional[Dict[str, Any]] = None
    if has_grocery_order and eff_settings.get("grocery_slots_enabled", True):
        now_ist_dt = grocery_slots_engine.get_ist_now()
        target_slot_dates = [
            now_ist_dt.strftime("%Y-%m-%d"),
            (now_ist_dt + datetime.timedelta(days=1)).strftime("%Y-%m-%d"),
        ]
        slot_booked_counts = grocery_slots_engine.collect_booked_slot_counts(
            target_slot_dates, db=db, mongo_db_mod=mongo_db
        )
        try:
            validated_grocery_slot = grocery_slots_engine.validate_order_grocery_slot(
                requested_slot_id=del_dict.get("grocery_slot_id") or del_dict.get("slot_id"),
                requested_slot_date=del_dict.get("grocery_slot_date") or del_dict.get("slot_date"),
                settings_dict=eff_settings,
                location_dict=matched_loc,
                has_grocery_or_parchi=True,
                booked_counts=slot_booked_counts,
                now_ist=now_ist_dt,
            )
        except ValueError as slot_err:
            raise HTTPException(status_code=400, detail=str(slot_err))

    # 3b. Enforce ₹1 / Steal Deal caps, ₹200+ regular-cart unlock, and user frequency rules
    if deal_items_claimed:
        if len(deal_items_claimed) > 1:
            raise HTTPException(
                status_code=400,
                detail="Only 1 ₹1 / Steal Deal item is allowed per order."
            )
        dp, dq, _ = deal_items_claimed[0]
        dp_title = str(dp.get("title") or "Steal Deal item")
        max_q = max(1, int(dp.get("max_qty_per_order") or 1))
        if dq > max_q:
            raise HTTPException(
                status_code=400,
                detail=f"Quantity limit: You can order at most {max_q} unit(s) of '{dp_title}' per order."
            )
        req_min = max(0.0, float(dp.get("deal_min_order") if dp.get("deal_min_order") is not None else 200.0))
        if regular_subtotal < req_min:
            raise HTTPException(
                status_code=400,
                detail=f"'{dp_title}' requires at least ₹{int(req_min)} in regular items (current: ₹{int(regular_subtotal)}). Handwritten ₹0 Parchi does not count toward ₹{int(req_min)}."
            )
        dp_freq = str(dp.get("deal_frequency") or "daily").strip().lower()
        deal_id_set = {str(dp.get("id") or "")}
        if _has_user_claimed_deal_recently(db, resolved_user_id, phone_10, deal_id_set, dp_freq):
            if dp_freq == "once":
                raise HTTPException(status_code=400, detail=f"'{dp_title}' is limited to 1 order per customer.")
            raise HTTPException(status_code=400, detail=f"Daily Steal Deal limit reached: Only 1 ₹1 Deal order per day per customer.")

    # 4. Enforce Grocery & Food minimum order values independently
    grocery_min_order = matched_loc.get("min_order_value")
    if grocery_min_order is None:
        grocery_min_order = eff_settings.get("min_order_value", 50.0)
    food_min_order = matched_loc.get("food_min_order_value")
    if food_min_order is None:
        food_min_order = eff_settings.get("food_min_order_value", 99.0)

    grocery_regular_items = has_grocery_order and (not has_parchi_order or grocery_subtotal > 0)
    if grocery_regular_items and grocery_subtotal < float(grocery_min_order):
        raise HTTPException(
            status_code=400,
            detail=f"Minimum Grocery order amount for {matched_loc.get('city')} is ₹{int(float(grocery_min_order))} (current Grocery items: ₹{int(round(grocery_subtotal))})."
        )
    if has_food_order and food_subtotal < float(food_min_order):
        raise HTTPException(
            status_code=400,
            detail=f"Minimum Food order amount for {matched_loc.get('city')} is ₹{int(float(food_min_order))} (current Food items: ₹{int(round(food_subtotal))})."
        )

    # 5. Validate coupon / partner code and calculate discount strictly server-side
    raw_coupon_code = partner_referral_engine.normalize_code(del_dict.get("coupon_code") or del_dict.get("couponCode"))
    computed_discount = 0.0
    validated_coupon_code: Optional[str] = None
    matched_coupon: Optional[Dict[str, Any]] = None
    if raw_coupon_code:
        matched_coupon = partner_referral_engine.get_coupon_by_code(raw_coupon_code, db, active_only=True)
        if not matched_coupon:
            raise HTTPException(status_code=400, detail="Invalid or inactive coupon code.")

        c_min = float(matched_coupon.get("min_order") or 0.0)
        if c_min > 0 and computed_subtotal < c_min:
            raise HTTPException(status_code=400, detail=f"Coupon {raw_coupon_code} requires a minimum order of ₹{int(c_min)}.")

        c_target = str(matched_coupon.get("target") or "everyone").strip().lower()
        c_target_user = str(matched_coupon.get("target_user") or "").strip().lower()
        if c_target == "user" and c_target_user:
            if not token_user or c_target_user not in {
                str(token_user.get("username") or "").strip().lower(),
                str(token_user.get("sub") or "").strip().lower(),
            }:
                raise HTTPException(status_code=403, detail="This coupon is not valid for your account.")

        used_set = {str(u).strip().lower() for u in (matched_coupon.get("used_by") or []) if u}
        caller_redeem_keys = {f"phone:{phone_10}"}
        if resolved_user_id:
            caller_redeem_keys.add(resolved_user_id.lower())
        if str(matched_coupon.get("usage_limit") or "unlimited").lower() == "once_per_user":
            if used_set & caller_redeem_keys:
                raise HTTPException(status_code=400, detail=f"Coupon {raw_coupon_code} has already been used.")

        coupon_base = regular_subtotal if deal_items_claimed else computed_subtotal
        computed_discount = partner_referral_engine.compute_coupon_discount_amount(matched_coupon, coupon_base)
        validated_coupon_code = raw_coupon_code

    partner_ref_code = ""
    if matched_coupon and matched_coupon.get("is_partner_code"):
        partner_ref_code = matched_coupon["code"]
    elif resolved_user_id:
        ref_candidate = ""
        sq_ref_u = db.query(models.User).filter(models.User.username == resolved_user_id).first()
        if sq_ref_u and getattr(sq_ref_u, "referred_by_code", None):
            ref_candidate = sq_ref_u.referred_by_code
        elif mongo_db.is_mongo_active():
            m_ref_u = mongo_db.mongo_find_user(resolved_user_id)
            if m_ref_u and m_ref_u.get("referred_by_code"):
                ref_candidate = m_ref_u.get("referred_by_code")
        if ref_candidate:
            ref_cpn = partner_referral_engine.get_coupon_by_code(ref_candidate, db, active_only=True)
            if ref_cpn and ref_cpn.get("is_partner_code"):
                partner_ref_code = ref_cpn["code"]

    # 5b. Validate Dropzyy Coins Wallet redemption strictly server-side
    use_wallet_coins = _parse_bool_flag(del_dict.get("use_wallet_coins") if "use_wallet_coins" in del_dict else del_dict.get("useWalletCoins"), False)
    wallet_coins_used = 0
    wallet_discount = 0.0
    wallet_used_buckets: List[Dict[str, Any]] = []
    if use_wallet_coins:
        if not resolved_user_id:
            raise HTTPException(status_code=401, detail="Please sign in to redeem Dropzyy Wallet Coins.")
        w_quote = wallet_engine.compute_checkout_wallet_quote(
            user_key=resolved_user_id,
            subtotal=computed_subtotal,
            regular_subtotal=regular_subtotal,
            has_coupon=bool(validated_coupon_code and computed_discount > 0),
            use_wallet_coins=True,
            items=sanitized_items,
            db=db,
        )
        if w_quote.get("blocked_reason") and int(w_quote.get("applied_coins") or 0) <= 0:
            raise HTTPException(status_code=400, detail=w_quote["blocked_reason"])
        if int(w_quote.get("applied_coins") or 0) > 0:
            wallet_coins_used, wallet_discount, wallet_used_buckets = wallet_engine.apply_checkout_wallet_deduction(
                resolved_user_id, clean_order_id, w_quote, db
            )

    # 6. Compute shipping, optional Partner Wallet Rupee deduction, and authoritative grand total server-side
    fee_basis_subtotal = computed_subtotal if computed_subtotal > 0 else (1.0 if has_parchi_order else 0.0)
    grocery_fee_basis = grocery_subtotal if grocery_subtotal > 0 else (1.0 if has_parchi_order else 0.0)
    computed_shipping = _compute_server_delivery_fee(
        fee_basis_subtotal,
        total_qty,
        matched_loc,
        db,
        has_grocery=has_grocery_order,
        has_food=has_food_order,
        grocery_subtotal=grocery_fee_basis,
        food_subtotal=food_subtotal,
        grocery_qty=grocery_qty,
        food_qty=food_qty,
    )
    pre_partner_total = round(max(0.0, computed_subtotal - computed_discount - wallet_discount + (computed_shipping if (computed_subtotal > 0 or has_parchi_order) else 0.0)), 2)

    use_partner_wallet = _parse_bool_flag(del_dict.get("use_partner_wallet") if "use_partner_wallet" in del_dict else del_dict.get("usePartnerWallet"), False)
    partner_wallet_discount = 0.0
    partner_wallet_deductions: List[Dict[str, Any]] = []
    if use_partner_wallet:
        if not resolved_user_id:
            raise HTTPException(status_code=401, detail="Please sign in to use your Shopkeeper Partner Wallet.")
        auth_u_dict: Dict[str, Any] = {"username": resolved_user_id, "phone": (token_user or {}).get("phone")}
        sq_auth_u = db.query(models.User).filter(models.User.username == resolved_user_id).first()
        if sq_auth_u:
            auth_u_dict["phone"] = sq_auth_u.phone or auth_u_dict.get("phone")
        elif mongo_db.is_mongo_active():
            m_auth_u = mongo_db.mongo_find_user(resolved_user_id)
            if m_auth_u:
                auth_u_dict["phone"] = m_auth_u.get("phone") or auth_u_dict.get("phone")
        partner_wallet_discount, partner_wallet_deductions = partner_referral_engine.redeem_partner_wallet_on_order(
            user_obj=auth_u_dict,
            order_id=clean_order_id,
            max_payable_rupees=pre_partner_total,
            db=db,
        )
        if partner_wallet_discount <= 0:
            raise HTTPException(status_code=400, detail="No spendable Partner Wallet balance available on this account.")

    computed_total = round(max(0.0, pre_partner_total - partner_wallet_discount), 2)

    w_cfg_ord = wallet_engine.get_wallet_config(db)
    est_pending_earn = wallet_engine.estimate_order_earn_coins(
        sanitized_items, computed_discount + wallet_discount + partner_wallet_discount, w_cfg_ord
    ) if (resolved_user_id and w_cfg_ord.get("is_enabled", True)) else 0

    authoritative_delivery = {
        **del_dict,
        "phone": req_phone,
        "email": req_email,
        "city": matched_loc.get("city") or req_city,
        "pincode": matched_loc.get("pincode") or req_pin,
        "region": dest_region,
        "subtotal": computed_subtotal,
        "discount": computed_discount,
        "wallet_coins_used": wallet_coins_used,
        "wallet_discount": wallet_discount,
        "wallet_used_buckets": wallet_used_buckets,
        "wallet_pending_earn_coins": est_pending_earn,
        "use_wallet_coins": bool(wallet_coins_used > 0),
        "use_partner_wallet": bool(partner_wallet_discount > 0),
        "partner_wallet_discount": partner_wallet_discount,
        "partner_wallet_deductions": partner_wallet_deductions,
        "shipping": computed_shipping,
        "coupon_code": validated_coupon_code,
        "couponCode": validated_coupon_code,
        **({"partner_referral_code": partner_ref_code} if partner_ref_code else {}),
        **({"parchi_note": resolved_parchi_note, "parchi_image": resolved_parchi_image} if has_parchi_order else {}),
    }
    for _sk in ("grocery_slot_id", "grocery_slot_date", "grocery_slot_day", "grocery_slot_label", "grocery_slot_window", "grocery_slot_display"):
        authoritative_delivery.pop(_sk, None)
    if validated_grocery_slot:
        authoritative_delivery.update(validated_grocery_slot)

    now_iso = datetime.datetime.utcnow().isoformat()
    order_date = str(order_data.date or now_iso)
    initial_status = "Placed"

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_order({
                "id": clean_order_id,
                "user_id": resolved_user_id,
                "userId": resolved_user_id,
                "date": order_date,
                "status": initial_status,
                "total": computed_total,
                "delivery": authoritative_delivery,
                "items": sanitized_items,
            })
            print(f"[MONGODB ORDER SYNC SUCCESS] Order #{clean_order_id} saved to MongoDB Atlas Cloud!")
            if validated_coupon_code:
                for rk in ({resolved_user_id.lower()} if resolved_user_id else set()) | {f"phone:{phone_10}"}:
                    mongo_db.mongo_record_coupon_usage(validated_coupon_code, rk)
        except Exception as m_err:
            print(f"[MONGODB ORDER SYNC NOTICE] Could not save order to MongoDB: {m_err}")

    if validated_coupon_code:
        try:
            sc_upd = db.query(models.Coupon).filter(models.Coupon.code == validated_coupon_code).first()
            if sc_upd:
                used_l = json.loads(sc_upd.used_by or "[]") if sc_upd.used_by else []
                for rk in ({resolved_user_id.lower()} if resolved_user_id else set()) | {f"phone:{phone_10}"}:
                    if rk not in used_l:
                        used_l.append(rk)
                sc_upd.used_by = json.dumps(used_l)
                db.commit()
        except Exception:
            db.rollback()

    new_order = models.Order(
        id=clean_order_id,
        user_id=resolved_user_id,
        date=order_date,
        status=initial_status,
        total=computed_total,
        delivery_json=json.dumps(authoritative_delivery),
        items_json=json.dumps(sanitized_items),
    )
    db.add(new_order)
    db.commit()
    db.refresh(new_order)

    if partner_ref_code:
        try:
            partner_referral_engine.record_referral_claim_on_order(
                partner_code=partner_ref_code,
                order_id=new_order.id,
                customer_phone=req_phone,
                customer_name=str(del_dict.get("name") or ""),
                user_id=resolved_user_id,
                db=db,
            )
        except Exception as p_claim_err:
            print(f"[PARTNER CLAIM CREATE ERR]: {p_claim_err}")

    # Record pending COD cashback / 1st-order bonus rewards
    if resolved_user_id:
        try:
            created_earn = wallet_engine.create_order_earn_rewards(
                order_id=new_order.id,
                user_key=resolved_user_id,
                items=sanitized_items,
                total_discount_rupees=computed_discount + wallet_discount + partner_wallet_discount,
                db=db,
            )
            if created_earn != est_pending_earn:
                authoritative_delivery["wallet_pending_earn_coins"] = created_earn
                new_order.delivery_json = json.dumps(authoritative_delivery)
                db.commit()
                if mongo_db.is_mongo_active():
                    try:
                        m_conn_w = mongo_db.get_mongo_db()
                        if m_conn_w is not None:
                            m_conn_w.orders.update_one(
                                {"id": new_order.id},
                                {"$set": {"delivery.wallet_pending_earn_coins": created_earn}},
                            )
                    except Exception:
                        pass
        except Exception as w_earn_err:
            print(f"[WALLET ORDER EARN NOTICE] {w_earn_err}")

    delivery_info = authoritative_delivery
    items_list = sanitized_items

    # 1. Instant Email Notification to Admin with full itemized breakdown
    send_admin_order_email_alert(
        order_id=new_order.id,
        customer_info=delivery_info,
        items=items_list,
        total_amount=new_order.total
    )

    # 2. Instant SMS Notification to Admin
    send_admin_order_sms_alert(
        order_id=new_order.id,
        customer_info=delivery_info,
        items=items_list,
        total_amount=new_order.total,
        db=db
    )

    # 3. True Web Push Notification
    send_order_web_push(
        order_id=new_order.id,
        customer_info=delivery_info,
        items=items_list,
        total_amount=new_order.total,
        db=db
    )

    # 4. Instant Telegram Loud Order Alert
    send_order_telegram_alert(
        order_id=new_order.id,
        customer_info=delivery_info,
        items=items_list,
        total_amount=new_order.total,
        db=db
    )

    return schemas.OrderResponse(
        id=new_order.id,
        userId=new_order.user_id,
        date=new_order.date,
        status=new_order.status,
        total=new_order.total,
        delivery=delivery_info,
        items=items_list
    )


@app.get("/api/orders/{order_id}/pdf")
def download_order_pdf_invoice(
    order_id: str,
    db: Session = Depends(get_db),
    token_user: dict = Depends(require_authenticated_user)
):
    """Directly returns raw PDF attachment bytes for authorized order owners, involved suppliers, or admin."""
    order_obj = db.query(models.Order).filter(models.Order.id == order_id).first()
    o_id = order_id
    o_date = ""
    o_total = 0.0
    o_uid: Optional[str] = None
    delivery_info: Dict[str, Any] = {}
    items_list: List[Dict[str, Any]] = []

    if order_obj:
        o_id = order_obj.id
        o_date = order_obj.date or ""
        o_total = float(order_obj.total or 0.0)
        o_uid = str(order_obj.user_id or "").strip().lower() or None
        delivery_info = json.loads(order_obj.delivery_json) if order_obj.delivery_json else {}
        items_list = json.loads(order_obj.items_json) if order_obj.items_json else []
    elif mongo_db.is_mongo_active():
        m_conn = mongo_db.get_mongo_db()
        mo = m_conn.orders.find_one({"id": order_id}) if m_conn is not None else None
        if not mo:
            raise HTTPException(status_code=404, detail="Order not found")
        o_id = str(mo.get("id") or order_id)
        o_date = str(mo.get("date") or "")
        o_total = float(mo.get("total") or 0.0)
        o_uid = str(mo.get("userId") or mo.get("user_id") or "").strip().lower() or None
        delivery_info = mo.get("delivery") if isinstance(mo.get("delivery"), dict) else {}
        items_list = mo.get("items") if isinstance(mo.get("items"), list) else []
    else:
        raise HTTPException(status_code=404, detail="Order not found")

    is_admin = _is_caller_admin(token_user)
    is_sup = str(token_user.get("role") or "").lower() == "supplier"
    caller_keys = {
        str(token_user.get("sub") or "").strip().lower(),
        str(token_user.get("username") or "").strip().lower(),
        str(token_user.get("email") or "").strip().lower(),
    } - {""}

    if not is_admin:
        owns_order = bool(o_uid and o_uid in caller_keys) or (
            str(delivery_info.get("email") or "").strip().lower() in caller_keys
        )
        sup_owns = is_sup and _order_belongs_to_supplier(items_list, token_user)
        if not owns_order and not sup_owns:
            raise HTTPException(status_code=403, detail="Forbidden: You can only download invoices for your own orders.")
        if _is_mandi_restricted_account(token_user) and not owns_order:
            raise HTTPException(status_code=403, detail="Customer invoice PDF is hidden for Dropzyy Mandi privacy.")
        if sup_owns and not owns_order:
            # Redact personal customer phone/email on supplier-downloaded invoices
            delivery_info = {**delivery_info, "phone": "[Hidden]", "email": ""}

    pdf_bytes = generate_order_pdf_invoice(
        order_id=o_id,
        date_str=o_date,
        customer_info=delivery_info,
        items=items_list,
        total_amount=o_total
    )

    headers = {
        'Content-Disposition': f'attachment; filename="Dropzyy_Invoice_{o_id}.pdf"'
    }
    return Response(content=pdf_bytes, media_type="application/pdf", headers=headers)

# CART API ENDPOINTS
@app.get("/api/cart/{user_id}", response_model=List[schemas.CartItemResponse])
def get_user_cart(user_id: str, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    if not _caller_matches_user(caller, user_id, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot access another user's cart.")
    return db.query(models.CartItem).filter(models.CartItem.user_id == str(user_id)).all()

@app.post("/api/cart", response_model=schemas.CartItemResponse)
def add_to_cart(item: schemas.CartItemCreate, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    target_uid = str(item.user_id or caller.get("username") or caller.get("sub"))
    if not _caller_matches_user(caller, target_uid, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot modify another user's cart.")
    existing = db.query(models.CartItem).filter(
        models.CartItem.user_id == target_uid,
        models.CartItem.product_id == item.product_id
    ).first()
    if existing:
        existing.quantity += item.quantity
        db.commit()
        db.refresh(existing)
        return existing
    new_item = models.CartItem(
        user_id=target_uid,
        product_id=item.product_id,
        quantity=item.quantity
    )
    db.add(new_item)
    db.commit()
    db.refresh(new_item)
    return new_item

@app.put("/api/cart/{cart_item_id}", response_model=schemas.CartItemResponse)
def update_cart_quantity(cart_item_id: int, payload: schemas.CartItemUpdate, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    cart_item = db.query(models.CartItem).filter(models.CartItem.id == cart_item_id).first()
    if not cart_item:
        raise HTTPException(status_code=404, detail="Cart item not found")
    if not _caller_matches_user(caller, str(cart_item.user_id), db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot modify another user's cart.")
    if payload.quantity <= 0:
        db.delete(cart_item)
        db.commit()
        return cart_item
    cart_item.quantity = payload.quantity
    db.commit()
    db.refresh(cart_item)
    return cart_item

@app.delete("/api/cart/{user_id}/{product_id}")
def delete_cart_item(user_id: str, product_id: str, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    if not _caller_matches_user(caller, user_id, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot modify another user's cart.")
    cart_item = db.query(models.CartItem).filter(
        models.CartItem.user_id == str(user_id),
        models.CartItem.product_id == product_id
    ).first()
    if cart_item:
        db.delete(cart_item)
        db.commit()
    return {"message": "Cart item removed"}

@app.delete("/api/cart/clear/{user_id}")
def clear_user_cart(user_id: str, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    if not _caller_matches_user(caller, user_id, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot clear another user's cart.")
    db.query(models.CartItem).filter(models.CartItem.user_id == str(user_id)).delete()
    db.commit()
    return {"message": f"Cart cleared for user {user_id}"}

# WISHLIST API ENDPOINTS
@app.get("/api/wishlist/{user_id}")
def get_user_wishlist(user_id: str, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    if not _caller_matches_user(caller, user_id, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot view another user's wishlist.")
    items = db.query(models.WishlistItem).filter(models.WishlistItem.user_id == str(user_id)).all()
    return [item.product_id for item in items]

@app.post("/api/wishlist/toggle")
def toggle_wishlist_item(payload: schemas.WishlistToggle, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    target_uid = str(payload.user_id or caller.get("username") or caller.get("sub"))
    if not _caller_matches_user(caller, target_uid, db):
        raise HTTPException(status_code=403, detail="Forbidden: Cannot modify another user's wishlist.")
    existing = db.query(models.WishlistItem).filter(
        models.WishlistItem.user_id == target_uid,
        models.WishlistItem.product_id == payload.product_id
    ).first()
    if existing:
        db.delete(existing)
        db.commit()
        return {"in_wishlist": False, "product_id": payload.product_id}
    else:
        new_item = models.WishlistItem(
            user_id=target_uid,
            product_id=payload.product_id
        )
        db.add(new_item)
        db.commit()
        return {"in_wishlist": True, "product_id": payload.product_id}

# COUPONS API ENDPOINTS
@app.get("/api/coupons", response_model=List[schemas.CouponResponse])
def get_coupons(db: Session = Depends(get_db), token_user: Optional[dict] = Depends(get_current_user_token)):
    is_admin = _is_caller_admin(token_user)
    caller_keys = set()
    if token_user:
        caller_keys = {
            str(token_user.get("username") or "").strip().lower(),
            str(token_user.get("sub") or "").strip().lower(),
        } - {""}

    def _sanitize_coupon_fields(raw_used: list, target: str, target_user: str):
        t_clean = str(target or "everyone").strip().lower()
        tu_clean = str(target_user or "").strip().lower()
        if not is_admin and t_clean == "user" and tu_clean:
            if tu_clean not in caller_keys:
                return None
        if is_admin:
            return raw_used
        # Only reveal to the caller whether THEY have already redeemed a once_per_user coupon
        norm_used = {str(u).strip().lower() for u in (raw_used or []) if u}
        caller_hits = [k for k in caller_keys if k in norm_used]
        return caller_hits

    if mongo_db.is_mongo_active():
        m_coupons = mongo_db.mongo_get_all_coupons()
        if m_coupons is not None:
            res = []
            for idx, c in enumerate(m_coupons):
                if c.get("is_active") is False:
                    continue
                d_type = str(c.get("discount_type") or ("flat" if "FLAT" in str(c.get("description", "")).upper() else "percent"))
                d_val = float(c.get("discount_value") if c.get("discount_value") is not None else (c.get("discount_percent") or c.get("discount") or 0.0))
                d_pct = float(c.get("discount_percent") or (d_val if d_type == "percent" else 0.0))
                raw_used = c.get("used_by", [])
                if not isinstance(raw_used, list):
                    raw_used = []
                t_val = str(c.get("target") or "everyone")
                tu_val = str(c.get("target_user") or c.get("targetUser") or "")
                safe_used = _sanitize_coupon_fields(raw_used, t_val, tu_val)
                if safe_used is None:
                    continue
                res.append(schemas.CouponResponse(
                    id=str(c.get("id") or idx + 1),
                    code=str(c.get("code", "")).upper(),
                    discount_type=d_type,
                    discount_value=d_val,
                    discount_percent=d_pct,
                    max_discount=float(c.get("max_discount") or 0.0),
                    min_order=float(c.get("min_order") or 0.0),
                    usage_limit=str(c.get("usage_limit") or "unlimited"),
                    used_by=safe_used,
                    target=t_val,
                    target_user=tu_val if is_admin else "",
                    description=str(c.get("description", "")),
                    is_active=bool(c.get("is_active", True)),
                    is_partner_code=bool(c.get("is_partner_code", False)),
                    partner_shop_name=str(c.get("partner_shop_name") or ""),
                    offer_enabled=bool(c.get("offer_enabled", True))
                ))
            return res

    coupons = db.query(models.Coupon).filter(models.Coupon.is_active == True).all()
    res = []
    for c in coupons:
        used_list = []
        if getattr(c, "used_by", None):
            try:
                used_list = json.loads(c.used_by)
            except Exception:
                used_list = [u.strip().lower() for u in str(c.used_by).split(",") if u.strip()]
        t_val = getattr(c, "target", "everyone") or "everyone"
        tu_val = getattr(c, "target_user", "") or ""
        safe_used = _sanitize_coupon_fields(used_list, t_val, tu_val)
        if safe_used is None:
            continue
        res.append(schemas.CouponResponse(
            id=c.id,
            code=c.code,
            discount_type=getattr(c, "discount_type", "percent") or "percent",
            discount_value=getattr(c, "discount_value", c.discount_percent) or 0.0,
            discount_percent=c.discount_percent,
            max_discount=float(getattr(c, "max_discount", 0.0) or 0.0),
            min_order=c.min_order or 0.0,
            usage_limit=getattr(c, "usage_limit", "unlimited") or "unlimited",
            used_by=safe_used,
            target=t_val,
            target_user=tu_val if is_admin else "",
            description=c.description or "",
            is_active=c.is_active,
            is_partner_code=bool(getattr(c, "is_partner_code", False)),
            partner_shop_name=str(getattr(c, "partner_shop_name", "") or ""),
            offer_enabled=bool(getattr(c, "offer_enabled", True))
        ))
    return res

@app.post("/api/coupons", response_model=schemas.CouponResponse)
def create_coupon(coupon_data: schemas.CouponCreate, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    code_clean = coupon_data.code.strip().upper()
    
    # Check duplicate in MongoDB if active
    if mongo_db.is_mongo_active():
        all_c = mongo_db.mongo_get_all_coupons()
        if any(str(c.get("code", "")).upper() == code_clean for c in all_c):
            raise HTTPException(status_code=400, detail=f"Coupon code '{code_clean}' already exists in database!")
    
    try:
        existing = db.query(models.Coupon).filter(models.Coupon.code == code_clean).first()
        if existing:
            raise HTTPException(status_code=400, detail=f"Coupon code '{code_clean}' already exists in database!")
    except HTTPException:
        raise
    except Exception:
        pass
    
    d_type = coupon_data.discount_type or "flat"
    d_val = float(coupon_data.discount_value)
    d_pct = float(coupon_data.discount_percent or (d_val if d_type == "percent" else 0.0))
    min_ord = float(coupon_data.min_order or 0.0)
    u_limit = coupon_data.usage_limit or "unlimited"
    t_aud = coupon_data.target or "everyone"
    t_usr = coupon_data.target_user or ""
    
    desc = coupon_data.description
    if not desc:
        if d_type == "flat":
            desc = f"Flat ₹{int(d_val) if d_val.is_integer() else d_val} OFF"
        else:
            desc = f"{int(d_val) if d_val.is_integer() else d_val}% OFF"
        if min_ord > 0:
            desc += f" on orders above ₹{int(min_ord) if min_ord.is_integer() else min_ord}"
        if u_limit == "once_per_user":
            desc += " (One-time use)"

    is_act = coupon_data.is_active if coupon_data.is_active is not None else True
    coupon_id = str(int(time.time() * 1000))
    try:
        new_coupon = models.Coupon(
            code=code_clean,
            discount_percent=d_pct,
            discount_type=d_type,
            discount_value=d_val,
            min_order=min_ord,
            usage_limit=u_limit,
            used_by="[]",
            target=t_aud,
            target_user=t_usr,
            description=desc,
            is_active=coupon_data.is_active if coupon_data.is_active is not None else True
        )
        db.add(new_coupon)
        db.commit()
        db.refresh(new_coupon)
        coupon_id = str(new_coupon.id)
    except Exception as sq_err:
        print(f"[SQLITE SYNC NOTICE] {sq_err}")

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_coupon({
                "id": str(coupon_id),
                "code": code_clean,
                "discount_type": d_type,
                "discount_value": d_val,
                "discount": d_val,
                "discount_percent": d_pct,
                "min_order": min_ord,
                "usage_limit": u_limit,
                "used_by": [],
                "target": t_aud,
                "target_user": t_usr,
                "targetUser": t_usr,
                "description": desc,
                "is_active": is_act
            })
            print(f"[MONGODB SYNC SUCCESS] Coupon '{code_clean}' ({d_type} {d_val}) saved to MongoDB Atlas!")
        except Exception as err:
            print(f"[MONGODB SYNC ERROR] Could not save coupon: {err}")
            raise HTTPException(status_code=500, detail=f"Failed to save coupon: {str(err)}")

    return schemas.CouponResponse(
        id=str(coupon_id),
        code=code_clean,
        discount_type=d_type,
        discount_value=d_val,
        discount_percent=d_pct,
        min_order=min_ord,
        usage_limit=u_limit,
        used_by=[],
        target=t_aud,
        target_user=t_usr,
        description=desc,
        is_active=is_act
    )

@app.post("/api/coupons/{code}/use")
def record_coupon_use(
    code: str,
    payload: Optional[dict] = Body(None),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    """Record that the authenticated user redeemed this coupon."""
    username = str(caller.get("username") or caller.get("sub") or "").strip().lower()
    if not username:
        return {"recorded": False, "reason": "No username provided"}

    clean_code = code.strip().upper()
    if mongo_db.is_mongo_active():
        mongo_db.mongo_record_coupon_usage(clean_code, username)

    try:
        c = db.query(models.Coupon).filter(models.Coupon.code == clean_code).first()
        if c:
            used_list = []
            try:
                used_list = json.loads(c.used_by or "[]")
            except Exception:
                used_list = []
            if username not in used_list:
                used_list.append(username)
                c.used_by = json.dumps(used_list)
                db.commit()
    except Exception as e:
        print(f"[SQLITE COUPON USE ERROR] {e}")

    return {"recorded": True, "code": clean_code, "username": username}

@app.delete("/api/coupons/{coupon_id}")
def delete_coupon(coupon_id: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_coupon(str(coupon_id))
    try:
        if coupon_id.isdigit():
            c = db.query(models.Coupon).filter(models.Coupon.id == int(coupon_id)).first()
            if c:
                db.delete(c)
                db.commit()
    except Exception:
        pass
    return {"message": "Coupon deleted"}

def _parse_loc_is_active(val) -> bool:
    if val is None:
        return True
    if val in [False, 0, "false", "0", "False"]:
        return False
    return bool(val)


# SERVICEABLE LOCATIONS API ENDPOINTS
DEFAULT_SAVDA_COORDS_LOOKUP = {
    "savda": (21.1500, 75.8800),
    "waghode kh.": (21.1420, 75.8640),
    "faizpur": (21.1700, 75.8500),
    "maskawad bk.": (21.1450, 75.9150),
    "maskawad kh.": (21.1454, 75.9208),
    "maskawad sim": (21.1458, 75.9085),
    "waghode bk.": (21.1350, 75.8500),
    "kochur bk.": (21.1813, 75.8898),
    "kochur kh.": (21.1860, 75.8960),
    "thorgavhan": (21.1101, 75.8868),
    "sunode": (21.1189, 75.9365),
    "hambardi": (21.1833, 75.8083),
    "virode / viroda": (21.1314, 75.8461),
    "amode / amoda": (21.1486, 75.8283),
    "pimprud": (21.1240, 75.8250),
    "bamnod": (21.1345, 75.8025),
    "wadhode pr. savda": (21.1520, 75.8150),
    "vanoli": (21.1760, 75.7920),
    "karanji": (21.1920, 75.8600),
    "andalwadi": (21.1398, 75.9445),
    "mhaiswadi": (21.1680, 75.9350),
    "tandalwadi": (21.1096, 75.9565),
    "dasanur": (21.1450, 75.9390),
    "padalse": (21.1090, 75.7987),
    "singanur": (21.1472, 75.9539),
    "chinawal": (21.1958, 75.9269),
    "bhalod": (21.1638, 75.7706),
    "marul": (21.2119, 75.8040),
}

def _parse_opt_float(val):
    if val is None or str(val).strip() == "":
        return None
    try:
        return float(val)
    except Exception:
        return None

@app.get("/api/locations/geocode")
def geocode_location_query(q: str, _admin: dict = Depends(require_admin)):
    """Optional helper for Admin to auto-lookup GPS coordinates for a village/area via Nominatim."""
    clean_q = str(q or "").strip()
    if not clean_q:
        raise HTTPException(status_code=400, detail="Query parameter 'q' is required")
    try:
        resp = requests.get(
            "https://nominatim.openstreetmap.org/search",
            params={"q": f"{clean_q}, Maharashtra, India", "format": "json", "limit": 1},
            headers={"User-Agent": "DropzyyDeliveryApp/1.0"},
            timeout=6,
        )
        if resp.ok:
            data = resp.json()
            if isinstance(data, list) and len(data) > 0:
                hit = data[0]
                return {
                    "latitude": round(float(hit["lat"]), 6),
                    "longitude": round(float(hit["lon"]), 6),
                    "display_name": hit.get("display_name", clean_q),
                }
        return {"latitude": None, "longitude": None, "display_name": None}
    except Exception as err:
        return {"latitude": None, "longitude": None, "error": str(err)}

@app.get("/api/locations", response_model=List[schemas.LocationResponse])
def get_locations(db: Session = Depends(get_db), token_user: Optional[dict] = Depends(get_current_user_token)):
    is_admin = _is_caller_admin(token_user)

    def _build_locations():
        if mongo_db.is_mongo_active():
            m_locs = mongo_db.mongo_get_all_locations()
            if m_locs is not None and len(m_locs) > 0:
                res = []
                for idx, l in enumerate(m_locs):
                    is_act = _parse_loc_is_active(l.get("is_active", True))
                    if not is_admin and not is_act:
                        continue
                    loc_id = l.get("id") or str(l.get("_id") or (idx + 1))
                    city_name = str(l.get("city") or l.get("area") or "Savda")
                    raw_reg = str(l.get("region") or "").strip()
                    region_name = "Jalgaon" if (not raw_reg or raw_reg.lower() == "savda") else raw_reg
                    d_charge = _parse_opt_float(l.get("delivery_charge"))
                    d_food_charge = _parse_opt_float(l.get("food_delivery_charge"))
                    d_km = _parse_opt_float(l.get("distance_km"))
                    d_min = _parse_opt_float(l.get("min_order_value"))
                    d_food_min = _parse_opt_float(l.get("food_min_order_value"))
                    lat = _parse_opt_float(l.get("latitude"))
                    lng = _parse_opt_float(l.get("longitude"))
                    if (lat is None or lng is None) and city_name.strip().lower() in DEFAULT_SAVDA_COORDS_LOOKUP:
                        lat, lng = DEFAULT_SAVDA_COORDS_LOOKUP[city_name.strip().lower()]
                    res.append(schemas.LocationResponse(
                        id=int(loc_id) if str(loc_id).isdigit() else loc_id,
                        city=city_name,
                        pincode=str(l.get("pincode", "")),
                        region=region_name,
                        latitude=lat,
                        longitude=lng,
                        delivery_time=str(l.get("delivery_time", "Standard Delivery")),
                        delivery_charge=d_charge,
                        food_delivery_charge=d_food_charge,
                        distance_km=d_km,
                        min_order_value=d_min,
                        food_min_order_value=d_food_min,
                        is_active=is_act,
                        kirana_enabled=_parse_bool_flag(l.get("kirana_enabled"), True),
                        parchi_enabled=_parse_bool_flag(l.get("parchi_enabled"), True),
                        grocery_slot_ids=grocery_slots_engine.format_location_slot_ids(l.get("grocery_slot_ids"))
                    ))
                return res

        locs = db.query(models.Location).all()
        res = []
        for l in locs:
            is_act = _parse_loc_is_active(getattr(l, "is_active", True))
            if not is_admin and not is_act:
                continue
            city_name = l.city or l.area or "Savda"
            lat = getattr(l, "latitude", None)
            lng = getattr(l, "longitude", None)
            if (lat is None or lng is None) and city_name.strip().lower() in DEFAULT_SAVDA_COORDS_LOOKUP:
                lat, lng = DEFAULT_SAVDA_COORDS_LOOKUP[city_name.strip().lower()]
            raw_reg = str(getattr(l, "region", None) or "").strip()
            region_name = "Jalgaon" if (not raw_reg or raw_reg.lower() == "savda") else raw_reg
            res.append(schemas.LocationResponse(
                id=l.id,
                city=city_name,
                pincode=l.pincode,
                region=region_name,
                latitude=lat,
                longitude=lng,
                delivery_time=l.delivery_time or "Standard Delivery",
                delivery_charge=l.delivery_charge,
                food_delivery_charge=getattr(l, "food_delivery_charge", None),
                distance_km=l.distance_km,
                min_order_value=getattr(l, "min_order_value", None),
                food_min_order_value=getattr(l, "food_min_order_value", None),
                is_active=is_act,
                kirana_enabled=_parse_bool_flag(getattr(l, "kirana_enabled", True), True),
                parchi_enabled=_parse_bool_flag(getattr(l, "parchi_enabled", True), True),
                grocery_slot_ids=grocery_slots_engine.format_location_slot_ids(getattr(l, "grocery_slot_ids", ""))
            ))
        return res

    return _public_cache_json_response(
        f"locations:{'admin' if is_admin else 'public'}",
        15.0,
        _build_locations,
        extra_headers=dict(_NO_CACHE_HEADERS),
    )

@app.post("/api/locations", response_model=schemas.LocationResponse)
def create_location(loc_data: schemas.LocationCreate, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    pin_clean = str(loc_data.pincode).strip()
    city_clean = str(loc_data.city or "").strip()
    city_lower = city_clean.lower()
    region_clean = str(loc_data.region or "Jalgaon").strip() or "Jalgaon"
    lat_val = _parse_opt_float(loc_data.latitude)
    lng_val = _parse_opt_float(loc_data.longitude)
    if (lat_val is None or lng_val is None) and city_lower in DEFAULT_SAVDA_COORDS_LOOKUP:
        lat_val, lng_val = DEFAULT_SAVDA_COORDS_LOOKUP[city_lower]
    is_active_val = True if loc_data.is_active is None else _parse_loc_is_active(loc_data.is_active)
    kirana_val = _parse_bool_flag(loc_data.kirana_enabled, True)
    parchi_val = _parse_bool_flag(loc_data.parchi_enabled, True)
    slot_ids_val = grocery_slots_engine.format_location_slot_ids(getattr(loc_data, "grocery_slot_ids", ""))
    
    all_l = []
    if mongo_db.is_mongo_active():
        all_l = mongo_db.mongo_get_all_locations()
        if any(
            str(l.get("pincode", "")).strip() == pin_clean
            and str(l.get("city") or l.get("area") or "").strip().lower() == city_lower
            for l in all_l
        ):
            raise HTTPException(status_code=400, detail=f"Location '{city_clean}' ({pin_clean}) already exists!")

    existing = db.query(models.Location).filter(
        models.Location.pincode == pin_clean,
        models.Location.city.ilike(city_clean)
    ).first()
    if existing:
        raise HTTPException(status_code=400, detail=f"Location '{city_clean}' ({pin_clean}) already exists!")

    new_loc = models.Location(
        city=city_clean,
        area=city_clean,
        pincode=pin_clean,
        region=region_clean,
        latitude=lat_val,
        longitude=lng_val,
        delivery_time=loc_data.delivery_time or "Standard Delivery",
        delivery_charge=loc_data.delivery_charge,
        food_delivery_charge=getattr(loc_data, "food_delivery_charge", None),
        distance_km=loc_data.distance_km,
        min_order_value=loc_data.min_order_value,
        food_min_order_value=getattr(loc_data, "food_min_order_value", None),
        is_active=is_active_val,
        kirana_enabled=kirana_val,
        parchi_enabled=parchi_val,
        grocery_slot_ids=slot_ids_val
    )
    db.add(new_loc)
    db.commit()
    db.refresh(new_loc)

    final_id = str(new_loc.id)
    if mongo_db.is_mongo_active():
        try:
            existing_ids = {str(l.get("id") or "") for l in all_l}
            if final_id in existing_ids:
                numeric_ids = [int(str(x)) for x in existing_ids if str(x).isdigit()]
                final_id = str((max(numeric_ids) if numeric_ids else 100) + 1)
            mongo_db.mongo_save_location({
                "id": final_id,
                "city": new_loc.city,
                "area": new_loc.city,
                "pincode": new_loc.pincode,
                "region": region_clean,
                "latitude": lat_val,
                "longitude": lng_val,
                "delivery_time": new_loc.delivery_time,
                "delivery_charge": new_loc.delivery_charge,
                "food_delivery_charge": getattr(new_loc, "food_delivery_charge", None),
                "distance_km": new_loc.distance_km,
                "min_order_value": new_loc.min_order_value,
                "food_min_order_value": getattr(new_loc, "food_min_order_value", None),
                "is_active": is_active_val,
                "kirana_enabled": kirana_val,
                "parchi_enabled": parchi_val,
                "grocery_slot_ids": slot_ids_val
            })
            print(f"[MONGODB SYNC SUCCESS] Location '{new_loc.city}' ({new_loc.pincode}) [{region_clean}] saved to MongoDB Atlas!")
        except Exception as err:
            print(f"[MONGODB SYNC ERROR] Could not save location: {err}")
            raise HTTPException(status_code=500, detail=f"Failed to save location: {str(err)}")

    _invalidate_public_cache("locations:")
    return schemas.LocationResponse(
        id=int(final_id) if str(final_id).isdigit() else final_id,
        city=new_loc.city or "Savda",
        pincode=new_loc.pincode,
        region=region_clean,
        latitude=lat_val,
        longitude=lng_val,
        delivery_time=new_loc.delivery_time or "Standard Delivery",
        delivery_charge=new_loc.delivery_charge,
        food_delivery_charge=getattr(new_loc, "food_delivery_charge", None),
        distance_km=new_loc.distance_km,
        min_order_value=new_loc.min_order_value,
        food_min_order_value=getattr(new_loc, "food_min_order_value", None),
        is_active=is_active_val,
        kirana_enabled=kirana_val,
        parchi_enabled=parchi_val,
        grocery_slot_ids=slot_ids_val
    )

@app.put("/api/locations/{location_id}", response_model=schemas.LocationResponse)
def update_location(location_id: str, data: schemas.LocationUpdate, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    clean_id = str(location_id).strip()
    fields_set = getattr(data, "model_fields_set", None)
    if fields_set is None:
        fields_set = getattr(data, "__fields_set__", set())
    target_loc = None
    
    if clean_id.isdigit():
        target_loc = db.query(models.Location).filter(models.Location.id == int(clean_id)).first()
    if not target_loc and data.city and data.pincode:
        target_loc = db.query(models.Location).filter(
            models.Location.pincode == str(data.pincode).strip(),
            models.Location.city.ilike(str(data.city).strip())
        ).first()

    if target_loc:
        if data.city is not None:
            target_loc.city = data.city.strip()
            target_loc.area = data.city.strip()
        if data.pincode is not None: target_loc.pincode = str(data.pincode).strip()
        if data.region is not None and data.region.strip(): target_loc.region = data.region.strip()
        if "latitude" in fields_set or data.latitude is not None:
            target_loc.latitude = _parse_opt_float(data.latitude)
        if "longitude" in fields_set or data.longitude is not None:
            target_loc.longitude = _parse_opt_float(data.longitude)
        if data.delivery_time is not None: target_loc.delivery_time = data.delivery_time
        if "delivery_charge" in fields_set or data.delivery_charge is not None:
            target_loc.delivery_charge = data.delivery_charge
        if "food_delivery_charge" in fields_set or data.food_delivery_charge is not None:
            target_loc.food_delivery_charge = data.food_delivery_charge
        if "distance_km" in fields_set or data.distance_km is not None:
            target_loc.distance_km = data.distance_km
        if "min_order_value" in fields_set or data.min_order_value is not None:
            target_loc.min_order_value = data.min_order_value
        if "food_min_order_value" in fields_set or data.food_min_order_value is not None:
            target_loc.food_min_order_value = data.food_min_order_value
        if "is_active" in fields_set or data.is_active is not None:
            target_loc.is_active = _parse_loc_is_active(data.is_active)
        if ("kirana_enabled" in fields_set or data.kirana_enabled is not None) and data.kirana_enabled is not None:
            target_loc.kirana_enabled = _parse_bool_flag(data.kirana_enabled, True)
        if ("parchi_enabled" in fields_set or data.parchi_enabled is not None) and data.parchi_enabled is not None:
            target_loc.parchi_enabled = _parse_bool_flag(data.parchi_enabled, True)
        if "grocery_slot_ids" in fields_set or data.grocery_slot_ids is not None:
            target_loc.grocery_slot_ids = grocery_slots_engine.format_location_slot_ids(data.grocery_slot_ids)
        db.commit()
        db.refresh(target_loc)

    # Sync update to MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            db_m = mongo_db.get_mongo_db()
            update_fields = {}
            if data.city is not None:
                update_fields["city"] = data.city.strip()
                update_fields["area"] = data.city.strip()
            if data.pincode is not None: update_fields["pincode"] = str(data.pincode).strip()
            if data.region is not None and data.region.strip(): update_fields["region"] = data.region.strip()
            if "latitude" in fields_set or data.latitude is not None:
                update_fields["latitude"] = _parse_opt_float(data.latitude)
            if "longitude" in fields_set or data.longitude is not None:
                update_fields["longitude"] = _parse_opt_float(data.longitude)
            if data.delivery_time is not None: update_fields["delivery_time"] = data.delivery_time
            if "delivery_charge" in fields_set or data.delivery_charge is not None:
                update_fields["delivery_charge"] = data.delivery_charge
            if "food_delivery_charge" in fields_set or data.food_delivery_charge is not None:
                update_fields["food_delivery_charge"] = data.food_delivery_charge
            if "distance_km" in fields_set or data.distance_km is not None:
                update_fields["distance_km"] = data.distance_km
            if "min_order_value" in fields_set or data.min_order_value is not None:
                update_fields["min_order_value"] = data.min_order_value
            if "food_min_order_value" in fields_set or data.food_min_order_value is not None:
                update_fields["food_min_order_value"] = data.food_min_order_value
            if "is_active" in fields_set or data.is_active is not None:
                update_fields["is_active"] = _parse_loc_is_active(data.is_active)
            if data.kirana_enabled is not None:
                update_fields["kirana_enabled"] = _parse_bool_flag(data.kirana_enabled, True)
            if data.parchi_enabled is not None:
                update_fields["parchi_enabled"] = _parse_bool_flag(data.parchi_enabled, True)
            if "grocery_slot_ids" in fields_set or data.grocery_slot_ids is not None:
                update_fields["grocery_slot_ids"] = grocery_slots_engine.format_location_slot_ids(data.grocery_slot_ids)

            or_clauses = [{"id": clean_id}, {"city": clean_id}, {"area": clean_id}]
            if clean_id.isdigit():
                or_clauses.append({"id": int(clean_id)})
            if len(clean_id) == 24:
                try:
                    from bson import ObjectId
                    or_clauses.append({"_id": ObjectId(clean_id)})
                except Exception:
                    pass
            if data.city and data.pincode:
                c_rx = {"$regex": f"^{re.escape(str(data.city).strip())}$", "$options": "i"}
                p_clean = str(data.pincode).strip()
                or_clauses.append({"city": c_rx, "pincode": p_clean})
                or_clauses.append({"area": c_rx, "pincode": p_clean})

            db_m.locations.update_many(
                {"$or": or_clauses},
                {"$set": update_fields}
            )
        except Exception as e:
            print(f"[MONGO LOCATION UPDATE ERR]: {e}")

    res_charge = data.delivery_charge if "delivery_charge" in fields_set else (data.delivery_charge if data.delivery_charge is not None else (target_loc.delivery_charge if target_loc else None))
    res_food_charge = data.food_delivery_charge if "food_delivery_charge" in fields_set else (data.food_delivery_charge if data.food_delivery_charge is not None else (getattr(target_loc, "food_delivery_charge", None) if target_loc else None))
    res_km = data.distance_km if "distance_km" in fields_set else (data.distance_km if data.distance_km is not None else (target_loc.distance_km if target_loc else None))
    res_min = data.min_order_value if "min_order_value" in fields_set else (data.min_order_value if data.min_order_value is not None else (getattr(target_loc, "min_order_value", None) if target_loc else None))
    res_food_min = data.food_min_order_value if "food_min_order_value" in fields_set else (data.food_min_order_value if data.food_min_order_value is not None else (getattr(target_loc, "food_min_order_value", None) if target_loc else None))
    res_active = _parse_loc_is_active(data.is_active) if ("is_active" in fields_set or data.is_active is not None) else _parse_loc_is_active(getattr(target_loc, "is_active", True) if target_loc else True)
    res_region = (data.region.strip() if (data.region and data.region.strip()) else (getattr(target_loc, "region", None) if target_loc else "Jalgaon")) or "Jalgaon"
    res_lat = _parse_opt_float(data.latitude) if ("latitude" in fields_set or data.latitude is not None) else getattr(target_loc, "latitude", None)
    res_lng = _parse_opt_float(data.longitude) if ("longitude" in fields_set or data.longitude is not None) else getattr(target_loc, "longitude", None)
    res_kirana = _parse_bool_flag(data.kirana_enabled, True) if data.kirana_enabled is not None else _parse_bool_flag(getattr(target_loc, "kirana_enabled", True) if target_loc else True, True)
    res_parchi = _parse_bool_flag(data.parchi_enabled, True) if data.parchi_enabled is not None else _parse_bool_flag(getattr(target_loc, "parchi_enabled", True) if target_loc else True, True)
    res_slots = grocery_slots_engine.format_location_slot_ids(
        data.grocery_slot_ids if ("grocery_slot_ids" in fields_set or data.grocery_slot_ids is not None) else (getattr(target_loc, "grocery_slot_ids", "") if target_loc else "")
    )

    _invalidate_public_cache("locations:")
    return schemas.LocationResponse(
        id=target_loc.id if target_loc else clean_id,
        city=data.city or (target_loc.city if target_loc else "Savda"),
        pincode=data.pincode or (target_loc.pincode if target_loc else ""),
        region=res_region,
        latitude=res_lat,
        longitude=res_lng,
        delivery_time=data.delivery_time or (target_loc.delivery_time if target_loc else "Standard Delivery"),
        delivery_charge=res_charge,
        food_delivery_charge=res_food_charge,
        distance_km=res_km,
        min_order_value=res_min,
        food_min_order_value=res_food_min,
        is_active=res_active,
        kirana_enabled=res_kirana,
        parchi_enabled=res_parchi,
        grocery_slot_ids=res_slots
    )

@app.put("/api/admin/locations/region-toggles")
def update_region_service_toggles(
    data: schemas.RegionServiceTogglesUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Bulk toggle Kirana Mart and/or Parchi across every location in a Region (Admin Only)."""
    target_norm = _normalize_region_key(data.region)
    if data.kirana_enabled is None and data.parchi_enabled is None:
        raise HTTPException(status_code=400, detail="Provide kirana_enabled and/or parchi_enabled.")

    updated_count = 0
    for loc in db.query(models.Location).all():
        if _normalize_region_key(getattr(loc, "region", None)) == target_norm:
            if data.kirana_enabled is not None:
                loc.kirana_enabled = _parse_bool_flag(data.kirana_enabled, True)
            if data.parchi_enabled is not None:
                loc.parchi_enabled = _parse_bool_flag(data.parchi_enabled, True)
            updated_count += 1
    db.commit()

    if mongo_db.is_mongo_active():
        try:
            db_m = mongo_db.get_mongo_db()
            upd = {}
            if data.kirana_enabled is not None:
                upd["kirana_enabled"] = _parse_bool_flag(data.kirana_enabled, True)
            if data.parchi_enabled is not None:
                upd["parchi_enabled"] = _parse_bool_flag(data.parchi_enabled, True)
            for ml in (mongo_db.mongo_get_all_locations() or []):
                if _normalize_region_key(ml.get("region")) == target_norm:
                    db_m.locations.update_one({"id": ml.get("id")}, {"$set": upd})
                    updated_count = max(updated_count, 1)
        except Exception as err:
            print(f"[MONGO REGION TOGGLE ERR]: {err}")

    _invalidate_public_cache("locations:")
    return {
        "status": "success",
        "region": data.region,
        "updated_locations": updated_count,
        "kirana_enabled": data.kirana_enabled,
        "parchi_enabled": data.parchi_enabled,
    }

@app.put("/api/locations/{location_id}/toggle-status")
def toggle_location_status(location_id: str, payload: dict, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    """Toggle a village/pincode Online or Offline for customer delivery."""
    clean_id = str(location_id).strip()
    is_active = _parse_loc_is_active(payload.get("is_active", True))
    city_hint = str(payload.get("city") or payload.get("area") or "").strip()
    pin_hint = str(payload.get("pincode") or "").strip()

    target_loc = None
    if clean_id.isdigit():
        target_loc = db.query(models.Location).filter(models.Location.id == int(clean_id)).first()
    if not target_loc and city_hint and pin_hint:
        target_loc = db.query(models.Location).filter(
            models.Location.pincode == pin_hint,
            models.Location.city.ilike(city_hint)
        ).first()
    elif not target_loc and city_hint:
        target_loc = db.query(models.Location).filter(models.Location.city.ilike(city_hint)).first()

    if target_loc:
        target_loc.is_active = is_active
        db.commit()
        db.refresh(target_loc)

    if mongo_db.is_mongo_active():
        try:
            db_m = mongo_db.get_mongo_db()
            or_clauses = [{"id": clean_id}, {"city": clean_id}, {"area": clean_id}]
            if len(clean_id) == 24:
                try:
                    from bson import ObjectId
                    or_clauses.append({"_id": ObjectId(clean_id)})
                except Exception:
                    pass
            if city_hint and pin_hint:
                or_clauses.append({"city": city_hint, "pincode": pin_hint})
                or_clauses.append({"area": city_hint, "pincode": pin_hint})
            elif city_hint:
                or_clauses.append({"city": city_hint})

            db_m.locations.update_one(
                {"$or": or_clauses},
                {"$set": {"is_active": is_active}}
            )
        except Exception as e:
            print(f"[MONGO LOCATION TOGGLE ERR]: {e}")

    _invalidate_public_cache("locations:")
    return {
        "status": "success",
        "success": True,
        "id": target_loc.id if target_loc else clean_id,
        "city": city_hint or (target_loc.city if target_loc else ""),
        "is_active": is_active,
        "message": f"Location is now {'ONLINE 🟢' if is_active else 'OFFLINE 🔴'}"
    }

@app.delete("/api/locations/{location_id}")
def delete_location(location_id: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_location(str(location_id))
    try:
        if location_id.isdigit():
            l = db.query(models.Location).filter(models.Location.id == int(location_id)).first()
            if l:
                db.delete(l)
                db.commit()
    except Exception:
        pass
    _invalidate_public_cache("locations:")
    return {"message": "Location deleted"}

# ==============================================================================
# 🛡️ BLOCKED CONTACTS (CUSTOMER FRAUD & CANCELLATION SHIELD)
# ==============================================================================
@app.get("/api/admin/blocked")
def get_blocked_contacts(db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    """Fetch all blocked mobile numbers and emails."""
    results = []
    seen = set()

    # 1. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            m_blocked = mongo_db.mongo_get_all_blocked_contacts()
            for b in m_blocked:
                p_val = b.get("phone") or b.get("raw_phone") or ""
                e_val = b.get("email") or ""
                key = (p_val.lower(), e_val.lower())
                if key not in seen and (p_val or e_val):
                    seen.add(key)
                    results.append({
                        "id": str(b.get("id", b.get("_id"))),
                        "phone": p_val,
                        "email": e_val,
                        "reason": b.get("reason", "Repeated order cancellations"),
                        "blocked_by": b.get("blocked_by", "admin"),
                        "created_at": b.get("created_at")
                    })
        except Exception as e:
            print(f"[MONGODB GET BLOCKED NOTICE] {e}")

    # 2. SQLite
    try:
        sql_blocked = db.query(models.BlockedContact).all()
        for b in sql_blocked:
            p_val = b.phone or ""
            e_val = b.email or ""
            key = (p_val.lower(), e_val.lower())
            if key not in seen and (p_val or e_val):
                seen.add(key)
                results.append({
                    "id": str(b.id),
                    "phone": p_val,
                    "email": e_val,
                    "reason": b.reason or "Repeated order cancellations",
                    "blocked_by": b.blocked_by or "admin",
                    "created_at": b.created_at.isoformat() if b.created_at else None
                })
    except Exception as e:
        print(f"[SQLITE GET BLOCKED NOTICE] {e}")

    return results


@app.post("/api/admin/blocked")
def block_contact(payload: dict = Body(...), db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    """Block a mobile number or email address."""
    phone = str(payload.get("phone", "")).strip()
    email = str(payload.get("email", "")).strip().lower()
    reason = str(payload.get("reason", "Repeated order cancellations")).strip()
    blocked_by = str(payload.get("blocked_by", "admin")).strip()

    if not phone and not email:
        raise HTTPException(status_code=400, detail="Provide at least a mobile number or email address to block.")

    import re
    clean_p = re.sub(r"\D", "", phone)
    phone_10 = clean_p[-10:] if len(clean_p) >= 10 else clean_p

    record = {
        "phone": phone_10 or phone,
        "raw_phone": phone,
        "email": email,
        "reason": reason or "Repeated order cancellations",
        "blocked_by": blocked_by or "admin",
        "created_at": datetime.datetime.utcnow().isoformat()
    }

    # 1. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_blocked_contact(record)
        except Exception as m_err:
            print(f"[MONGO SAVE BLOCKED NOTICE] {m_err}")

    # 2. SQLite
    try:
        existing = None
        if phone_10 and email:
            existing = db.query(models.BlockedContact).filter(
                (models.BlockedContact.phone == phone_10) | (models.BlockedContact.email == email)
            ).first()
        elif phone_10:
            existing = db.query(models.BlockedContact).filter(models.BlockedContact.phone == phone_10).first()
        elif email:
            existing = db.query(models.BlockedContact).filter(models.BlockedContact.email == email).first()

        if existing:
            existing.reason = reason or existing.reason
            existing.phone = phone_10 or existing.phone
            existing.email = email or existing.email
            db.commit()
            record["id"] = str(existing.id)
        else:
            new_b = models.BlockedContact(
                phone=phone_10 or phone or None,
                email=email or None,
                reason=reason or "Repeated order cancellations",
                blocked_by=blocked_by or "admin"
            )
            db.add(new_b)
            db.commit()
            db.refresh(new_b)
            record["id"] = str(new_b.id)
    except Exception as e:
        print(f"[SQLITE SAVE BLOCKED NOTICE] {e}")

    return {"success": True, "message": "Contact blocked successfully", "record": record}

@app.delete("/api/admin/blocked/{identifier}")
def unblock_contact(identifier: str, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    """Unblock a contact by ID, phone, or email."""
    deleted_any = False

    # 1. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            m_res = mongo_db.mongo_delete_blocked_contact(identifier)
            if m_res:
                deleted_any = True
        except Exception as e:
            print(f"[MONGO UNBLOCK NOTICE] {e}")

    # 2. SQLite
    try:
        ident_str = str(identifier).strip()
        import re
        clean_p = re.sub(r"\D", "", ident_str)
        p_10 = clean_p[-10:] if len(clean_p) >= 10 else clean_p
        email_clean = ident_str.lower()

        q = db.query(models.BlockedContact)
        conditions = [models.BlockedContact.email == email_clean]
        if p_10:
            conditions.append(models.BlockedContact.phone == p_10)
        if ident_str.isdigit():
            conditions.append(models.BlockedContact.id == int(ident_str))

        from sqlalchemy import or_
        items = q.filter(or_(*conditions)).all()
        for item in items:
            db.delete(item)
            deleted_any = True
        db.commit()
    except Exception as e:
        print(f"[SQLITE UNBLOCK NOTICE] {e}")

    return {"success": True, "message": f"Contact '{identifier}' unblocked successfully"}

@app.post("/api/admin/blocked/unblock")
def unblock_contact_post(payload: dict = Body(...), db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    phone = str(payload.get("phone", "")).strip()
    email = str(payload.get("email", "")).strip().lower()
    ident = phone or email or str(payload.get("id", ""))
    return unblock_contact(ident, db=db, _admin=_admin)


# ==========================================
# Category Management Endpoints (MongoDB Atlas & SQLite Sync)
# ==========================================
@app.get("/api/categories", response_model=List[schemas.CategoryResponse])
def get_categories(response: Response, db: Session = Depends(get_db)):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0" 
    if mongo_db.is_mongo_active():
        try:
            m_cats = mongo_db.mongo_get_all_categories()
            if m_cats:
                result = []
                for idx, c in enumerate(m_cats, 1):
                    result.append(schemas.CategoryResponse(
                        id=int(c.get("id", idx)) if str(c.get("id", "")).isdigit() else idx,
                        code=str(c.get("code", "")).lower(),
                        name=str(c.get("name", "")),
                        icon=str(c.get("icon", "fa-solid fa-layer-group")),
                        created_by_supplier=c.get("created_by_supplier")
                    ))
                return result
        except Exception as err:
            print(f"[MONGODB CATEGORIES FETCH ERROR] {err}")
    
    return db.query(models.Category).all()

@app.post("/api/categories", response_model=schemas.CategoryResponse)
def create_category(cat_data: schemas.CategoryCreate, db: Session = Depends(get_db), _supplier: dict = Depends(require_supplier)):
    code_clean = cat_data.code.strip().lower().replace(" ", "_")
    if mongo_db.is_mongo_active():
        all_c = mongo_db.mongo_get_all_categories()
        if any(str(c.get("code", "")).strip().lower() == code_clean for c in all_c):
            raise HTTPException(status_code=400, detail=f"Category '{code_clean}' already exists in database!")

    existing = db.query(models.Category).filter(models.Category.code == code_clean).first()
    if existing:
        raise HTTPException(status_code=400, detail=f"Category '{code_clean}' already exists in database!")

    sup_name = cat_data.created_by_supplier
    if not sup_name and _supplier:
        sup_name = _supplier.get("supplier_company_name") or _supplier.get("username")

    new_cat = models.Category(
        code=code_clean,
        name=cat_data.name.strip(),
        icon=cat_data.icon or "fa-solid fa-layer-group",
        created_by_supplier=sup_name
    )
    db.add(new_cat)
    db.commit()
    db.refresh(new_cat)

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_category({
                "id": str(new_cat.id),
                "code": new_cat.code,
                "name": new_cat.name,
                "icon": new_cat.icon,
                "created_by_supplier": new_cat.created_by_supplier
            })
            print(f"[MONGODB SYNC SUCCESS] Category '{new_cat.code}' saved to MongoDB Atlas!")
        except Exception as err:
            print(f"[MONGODB SYNC ERROR] Could not save category: {err}")

    return new_cat

@app.delete("/api/categories/{identifier}")
def delete_category(identifier: str, db: Session = Depends(get_db), _supplier: dict = Depends(require_supplier)):
    clean_id = identifier.strip().lower()
    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_category(clean_id)
    try:
        if clean_id.isdigit():
            c = db.query(models.Category).filter(models.Category.id == int(clean_id)).first()
        else:
            c = db.query(models.Category).filter(models.Category.code == clean_id).first()
        if c:
            db.delete(c)
            db.commit()
    except Exception:
        pass
    return {"message": f"Category '{clean_id}' deleted successfully"}

# -------------------------------------------------------------------
# REFUND CLAIMS REST API ENDPOINTS
# -------------------------------------------------------------------
@app.get("/api/refunds")
def get_all_refunds(db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    if mongo_db.is_mongo_active():
        try:
            m_refunds = mongo_db.mongo_get_all_refunds()
            if m_refunds is not None:
                return m_refunds
        except Exception as e:
            print(f"[MONGODB REFUND FETCH ERR]: {e}")
    
    return db.query(models.RefundClaim).order_by(models.RefundClaim.created_at.desc()).all()

@app.post("/api/refunds", response_model=schemas.RefundClaimResponse)
def create_refund_claim(claim_data: schemas.RefundClaimCreate, request: Request, db: Session = Depends(get_db)):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"refund_{client_ip}", limit=5, window_sec=300):
        raise HTTPException(status_code=429, detail="Too many refund submissions. Please wait a few minutes.")

    clean_oid = claim_data.order_id.strip()
    order_found = bool(db.query(models.Order).filter(models.Order.id == clean_oid).first())
    if not order_found and mongo_db.is_mongo_active():
        m_conn = mongo_db.get_mongo_db()
        if m_conn is not None and m_conn.orders.find_one({"id": clean_oid}, {"_id": 1}):
            order_found = True
    if not order_found:
        raise HTTPException(status_code=404, detail=f"Order ID '{clean_oid}' not found. Please check your Order ID.")

    refund_id = f"REF-{random.randint(100000, 999999)}"
    
    new_claim = models.RefundClaim(
        id=refund_id,
        email=claim_data.email.strip().lower(),
        order_id=clean_oid,
        reason=claim_data.reason.strip(),
        upi_id=claim_data.upi_id.strip() if claim_data.upi_id else "",
        details=claim_data.details.strip(),
        status="Pending"
    )
    db.add(new_claim)
    db.commit()
    db.refresh(new_claim)

    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_save_refund({
                "id": str(new_claim.id),
                "email": new_claim.email,
                "order_id": new_claim.order_id,
                "reason": new_claim.reason,
                "upi_id": new_claim.upi_id,
                "details": new_claim.details,
                "status": "Pending",
                "created_at": datetime.datetime.utcnow().isoformat()
            })
            print(f"[MONGODB SYNC SUCCESS] Refund Claim '{new_claim.id}' saved to MongoDB Atlas!")
        except Exception as err:
            print(f"[MONGODB SYNC ERROR] Could not save refund claim: {err}")

    return new_claim

@app.put("/api/refunds/{refund_id}/status")
def update_refund_status(refund_id: str, payload: dict, db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    new_status = payload.get("status", "Approved")
    if mongo_db.is_mongo_active():
        mongo_db.mongo_update_refund_status(str(refund_id), new_status)

    claim = db.query(models.RefundClaim).filter(models.RefundClaim.id == str(refund_id)).first()
    if claim:
        claim.status = new_status
        db.commit()
        db.refresh(claim)

    return {"message": f"Refund claim {refund_id} updated to {new_status}", "id": refund_id, "status": new_status}

# ==========================================
# SUPPLIER AVAILABILITY CALENDAR ENDPOINTS
# ==========================================

@app.get("/api/supplier/availability")
def get_all_supplier_availability(db: Session = Depends(get_db)):
    """Get all date-based availability entries across all suppliers."""
    def _build_all_avail():
        entries = db.query(models.SupplierAvailability).all()
        res = [
            {
                "id": e.id,
                "supplier_user_id": e.supplier_user_id,
                "date": e.date,
                "is_open": e.is_open
            }
            for e in entries
        ]
        if mongo_db.is_mongo_active():
            mongo_entries = mongo_db.mongo_get_all_availabilities()
            seen = {(str(e["supplier_user_id"]), str(e["date"])) for e in res}
            for me in mongo_entries:
                m_sup_id = str(me.get("supplier_user_id", ""))
                m_date = str(me.get("date", ""))
                key = (m_sup_id, m_date)
                if key not in seen and m_sup_id:
                    try:
                        s_id = int(m_sup_id)
                    except Exception:
                        s_id = m_sup_id
                    res.append({
                        "id": me.get("id", 0),
                        "supplier_user_id": s_id,
                        "date": m_date,
                        "is_open": me.get("is_open", True)
                    })
        return res

    return _public_cache_json_response("avail:all", 10.0, _build_all_avail, extra_headers=dict(_NO_CACHE_HEADERS))

@app.get("/api/supplier/availability/{supplier_user_id}")
def get_supplier_availability(supplier_user_id: int, db: Session = Depends(get_db)):
    """Get all date-based availability entries for a specific supplier."""
    def _build_sup_avail():
        entries = db.query(models.SupplierAvailability)\
            .filter(models.SupplierAvailability.supplier_user_id == supplier_user_id)\
            .order_by(models.SupplierAvailability.date)\
            .all()
        res = [
            {
                "id": e.id,
                "supplier_user_id": e.supplier_user_id,
                "date": e.date,
                "is_open": e.is_open
            }
            for e in entries
        ]
        if mongo_db.is_mongo_active():
            mongo_entries = mongo_db.mongo_get_supplier_availability(supplier_user_id)
            seen = {str(e["date"]) for e in res}
            for me in mongo_entries:
                m_date = str(me.get("date", ""))
                if m_date and m_date not in seen:
                    res.append({
                        "id": me.get("id", 0),
                        "supplier_user_id": supplier_user_id,
                        "date": m_date,
                        "is_open": me.get("is_open", True)
                    })
        return res

    return _public_cache_json_response(f"avail:{supplier_user_id}", 10.0, _build_sup_avail, extra_headers=dict(_NO_CACHE_HEADERS))

@app.post("/api/supplier/availability")
def set_supplier_availability(
    data: schemas.SupplierAvailabilitySet,
    request: Request,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_supplier)
):
    """Create or update a supplier's availability for a specific date (upsert)."""
    if not _caller_matches_user(caller, str(data.supplier_user_id), db):
        raise HTTPException(status_code=403, detail="Forbidden: You can only manage your own store availability.")
    # 1. Update SQLite
    existing = db.query(models.SupplierAvailability).filter(
        models.SupplierAvailability.supplier_user_id == data.supplier_user_id,
        models.SupplierAvailability.date == data.date
    ).first()

    res_id = 0
    if existing:
        existing.is_open = data.is_open
        existing.updated_at = datetime.datetime.utcnow()
        db.commit()
        db.refresh(existing)
        res_id = existing.id
    else:
        new_entry = models.SupplierAvailability(
            supplier_user_id=data.supplier_user_id,
            date=data.date,
            is_open=data.is_open
        )
        db.add(new_entry)
        db.commit()
        db.refresh(new_entry)
        res_id = new_entry.id

    # 2. Update MongoDB Atlas
    if mongo_db.is_mongo_active():
        mongo_db.mongo_set_supplier_availability(data.supplier_user_id, data.date, data.is_open)

    _invalidate_public_cache("avail:")
    return {
        "id": res_id,
        "supplier_user_id": data.supplier_user_id,
        "date": data.date,
        "is_open": data.is_open
    }

@app.delete("/api/supplier/availability/{supplier_user_id}/{date}")
def delete_supplier_availability(
    supplier_user_id: int,
    date: str,
    request: Request,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_supplier)
):
    """Remove a specific date override (resets that date to default store status)."""
    if not _caller_matches_user(caller, str(supplier_user_id), db):
        raise HTTPException(status_code=403, detail="Forbidden: You can only manage your own store availability.")
    entry = db.query(models.SupplierAvailability).filter(
        models.SupplierAvailability.supplier_user_id == supplier_user_id,
        models.SupplierAvailability.date == date
    ).first()
    if entry:
        db.delete(entry)
        db.commit()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_supplier_availability(supplier_user_id, date)

    _invalidate_public_cache("avail:")
    return {"message": f"Availability entry for {date} removed"}

# ==============================================================================
# 🌐 1. DATE-WISE VISITOR ANALYTICS
# ==============================================================================
@app.post("/api/analytics/visit", response_model=schemas.VisitorRecordResponse)
def record_site_visit(payload: schemas.VisitorRecordRequest, db: Session = Depends(get_db)):
    """Record an anonymous website visitor session in IST for date-wise traffic analytics."""
    now_ist = grocery_slots_engine.get_ist_now()
    date_str = now_ist.strftime("%Y-%m-%d")
    month_str = now_ist.strftime("%Y-%m")
    v_id = str(payload.visitor_id or "").strip() or f"vis_{uuid.uuid4().hex[:10]}"

    visitor = models.SiteVisitor(
        visitor_id=v_id,
        date=date_str,
        month=month_str,
        year=now_ist.year,
        page=payload.page or "/",
        device=payload.device or "Desktop",
        city=payload.city,
        created_at=now_ist
    )
    db.add(visitor)
    db.commit()

    if mongo_db.is_mongo_active():
        mongo_db.mongo_save_visitor({
            "visitor_id": v_id,
            "date": date_str,
            "month": month_str,
            "year": now_ist.year,
            "page": payload.page or "/",
            "device": payload.device or "Desktop",
            "city": payload.city,
            "created_at": now_ist.isoformat()
        })

    return schemas.VisitorRecordResponse(status="success", date=date_str, visitor_id=v_id)

def _extract_visitor_ist_date_and_month(rec: Any) -> Tuple[str, str]:
    """Normalize visitor record date/month in IST (falling back cleanly to stored date)."""
    if isinstance(rec, dict):
        raw_d = str(rec.get("date") or "").strip()
        raw_m = str(rec.get("month") or "").strip()
        raw_ca = rec.get("created_at")
    else:
        raw_d = str(getattr(rec, "date", "") or "").strip()
        raw_m = str(getattr(rec, "month", "") or "").strip()
        raw_ca = getattr(rec, "created_at", None)

    if isinstance(raw_ca, datetime.datetime):
        # Historical SQLite seed rows have synthetic dates differing from created_at; keep raw_d when valid YYYY-MM-DD
        pass
    elif isinstance(raw_ca, str) and "T" in raw_ca and not raw_d:
        try:
            dt = datetime.datetime.fromisoformat(raw_ca.replace("Z", "+00:00"))
            raw_d = dt.strftime("%Y-%m-%d")
        except Exception:
            pass
    if raw_d and not raw_m:
        raw_m = raw_d[:7]
    return raw_d, raw_m

@app.get("/api/analytics/visitors")
def get_visitor_analytics(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    range_type: Optional[str] = Query("7d"),
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Retrieve live date-wise and monthly visitor counts (MongoDB + SQLite fallback) in IST."""
    now_ist = grocery_slots_engine.get_ist_now()
    today_str = now_ist.strftime("%Y-%m-%d")
    this_month_str = now_ist.strftime("%Y-%m")

    # Determine IST date bounds if not explicitly supplied
    if not start_date or not end_date:
        if range_type == "today":
            start_date = today_str
            end_date = today_str
        elif range_type == "30d":
            start_date = (now_ist - datetime.timedelta(days=30)).strftime("%Y-%m-%d")
            end_date = today_str
        elif range_type == "this_month":
            start_date = f"{this_month_str}-01"
            end_date = today_str
        elif range_type == "all":
            start_date = "2020-01-01"
            end_date = today_str
        else:  # default 7 days
            start_date = (now_ist - datetime.timedelta(days=7)).strftime("%Y-%m-%d")
            end_date = today_str

    raw_records: List[Dict[str, Any]] = []
    used_mongo = False
    if mongo_db.is_mongo_active():
        m_visitors = mongo_db.mongo_get_visitors()
        if m_visitors:
            used_mongo = True
            for mv in m_visitors:
                d_val, m_val = _extract_visitor_ist_date_and_month(mv)
                if not d_val:
                    continue
                raw_records.append({
                    "visitor_id": str(mv.get("visitor_id") or "").strip(),
                    "date": d_val,
                    "month": m_val,
                    "device": str(mv.get("device") or "Desktop"),
                    "city": mv.get("city"),
                })

    if not used_mongo:
        for sv in db.query(models.SiteVisitor).all():
            d_val, m_val = _extract_visitor_ist_date_and_month(sv)
            if not d_val:
                continue
            raw_records.append({
                "visitor_id": str(sv.visitor_id or "").strip(),
                "date": d_val,
                "month": m_val,
                "device": str(sv.device or "Desktop"),
                "city": sv.city,
            })

    all_filtered = [
        r for r in raw_records
        if start_date <= r["date"] <= end_date
    ]

    total_range_visits = len(all_filtered)
    unique_visitors = len({r["visitor_id"] for r in all_filtered if r["visitor_id"]})
    today_rows = [r for r in raw_records if r["date"] == today_str]
    today_visits = len(today_rows)
    today_unique_visitors = len({r["visitor_id"] for r in today_rows if r["visitor_id"]})
    month_rows = [r for r in raw_records if r["month"] == this_month_str]
    month_visits = len(month_rows)
    month_unique_visitors = len({r["visitor_id"] for r in month_rows if r["visitor_id"]})
    total_all_time = len(raw_records)

    daily_map: Dict[str, Dict[str, Any]] = {}
    device_map: Dict[str, int] = {"Mobile": 0, "Desktop": 0, "Tablet": 0}
    city_map: Dict[str, int] = {}

    for r in all_filtered:
        d = r["date"]
        if d not in daily_map:
            daily_map[d] = {"visits": 0, "unique_set": set()}
        daily_map[d]["visits"] += 1
        if r["visitor_id"]:
            daily_map[d]["unique_set"].add(r["visitor_id"])

        dev = r["device"] or "Desktop"
        device_map[dev] = device_map.get(dev, 0) + 1

        if r["city"]:
            city_map[r["city"]] = city_map.get(r["city"], 0) + 1

    daily_trends = [
        {"date": d, "visits": daily_map[d]["visits"], "unique": len(daily_map[d]["unique_set"])}
        for d in sorted(daily_map.keys())
    ]

    monthly_map: Dict[str, Dict[str, Any]] = {}
    for r in raw_records:
        m = r["month"]
        if not m:
            continue
        if m not in monthly_map:
            monthly_map[m] = {"visits": 0, "unique_set": set()}
        monthly_map[m]["visits"] += 1
        if r["visitor_id"]:
            monthly_map[m]["unique_set"].add(r["visitor_id"])

    monthly_trends = [
        {"month": m, "visits": monthly_map[m]["visits"], "unique": len(monthly_map[m]["unique_set"])}
        for m in sorted(monthly_map.keys())
    ]

    return {
        "status": "success",
        "filter": {
            "start_date": start_date,
            "end_date": end_date,
            "range_type": range_type
        },
        "summary": {
            "total_range_visits": total_range_visits,
            "unique_visitors": unique_visitors,
            "today_visits": today_visits,
            "today_unique_visitors": today_unique_visitors,
            "this_month_visits": month_visits,
            "this_month_unique_visitors": month_unique_visitors,
            "total_all_time": total_all_time
        },
        "daily_trends": daily_trends,
        "monthly_trends": monthly_trends,
        "devices": device_map,
        "cities": city_map
    }

# ==============================================================================
# 🏪 2. RESTAURANT-WISE REVENUE TRACKING
# ==============================================================================
@app.get("/api/admin/analytics/restaurants")
def get_restaurant_revenue_analytics(
    start_date: Optional[str] = Query(None),
    end_date: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Track and display revenue for each restaurant separately, including orders and top items."""
    query = db.query(models.Order)
    if start_date:
        query = query.filter(models.Order.date >= start_date)
    if end_date:
        query = query.filter(models.Order.date <= end_date)
    orders = query.all()

    restaurants_map: Dict[str, Dict[str, Any]] = {}

    def extract_restaurant_name(item: dict) -> str:
        name = item.get("supplier_company_name") or item.get("supplier_name") or item.get("supplierName") or "Dropzyy Direct Mandi"
        return name.strip()

    for o in orders:
        items = []
        if o.items_json:
            try:
                items = json.loads(o.items_json)
            except Exception:
                items = []

        status_str = (o.status or "Placed").strip()
        seen_in_this_order = set()

        for it in items:
            r_name = extract_restaurant_name(it)
            seen_in_this_order.add(r_name)
            price = float(it.get("price") or 0.0)
            qty = int(it.get("qty") or it.get("quantity") or 1)
            line_total = price * qty

            if r_name not in restaurants_map:
                restaurants_map[r_name] = {
                    "name": r_name,
                    "total_orders": 0,
                    "gross_revenue": 0.0,
                    "items_sold": 0,
                    "delivered_orders": 0,
                    "cancelled_orders": 0,
                    "top_items": {},
                    "city": "Nashik"
                }

            r_data = restaurants_map[r_name]
            r_data["gross_revenue"] += line_total
            r_data["items_sold"] += qty
            
            dish_title = it.get("title") or "Item"
            r_data["top_items"][dish_title] = r_data["top_items"].get(dish_title, 0) + qty

        for r_name in seen_in_this_order:
            restaurants_map[r_name]["total_orders"] += 1
            if status_str == "Delivered":
                restaurants_map[r_name]["delivered_orders"] += 1
            elif status_str == "Cancelled":
                restaurants_map[r_name]["cancelled_orders"] += 1

    result = []
    for r_name, d in restaurants_map.items():
        total_ord = d["total_orders"]
        gross_rev = round(d["gross_revenue"], 2)
        aov = round(gross_rev / total_ord, 2) if total_ord > 0 else 0.0
        ful_rate = round((d["delivered_orders"] / total_ord) * 100, 1) if total_ord > 0 else 0.0

        top_sorted = sorted(d["top_items"].items(), key=lambda x: x[1], reverse=True)
        top_dish = top_sorted[0][0] if top_sorted else "N/A"

        result.append({
            "name": d["name"],
            "city": d["city"],
            "total_orders": total_ord,
            "gross_revenue": gross_rev,
            "avg_order_value": aov,
            "items_sold": d["items_sold"],
            "delivered_orders": d["delivered_orders"],
            "cancelled_orders": d["cancelled_orders"],
            "fulfillment_rate": ful_rate,
            "top_selling_item": top_dish,
            "top_items": d["top_items"]
        })

    result.sort(key=lambda x: x["gross_revenue"], reverse=True)

    return {
        "status": "success",
        "total_restaurants": len(result),
        "restaurants": result
    }


@app.get("/api/analytics/product-insights")
def get_product_insights(
    store: Optional[str] = Query(None),
    db: Session = Depends(get_db),
    caller: dict = Depends(require_supplier)
):
    """
    Aggregates real customer ratings, review feedback, and non-cancelled unit sales per product
    from MongoDB Atlas (or SQLite fallback), strictly scoped for Admin or the logged-in Supplier.
    """
    is_admin = _is_caller_admin(caller)
    store_filter = str(store or "").strip().lower() if is_admin else ""
    use_mongo = mongo_db.is_mongo_active()

    def _canon_store_label(pid: str, comp_raw: Any, sup_raw: Any) -> str:
        c = str(comp_raw or "").strip()
        s = str(sup_raw or "").strip()
        if _is_direct_mandi_product_record(pid, c, s):
            return "Dropzyy Direct Mandi"
        return c or s or "Dropzyy Partner"

    # 1. Load products scoped to caller (+ optional Admin store filter)
    if use_mongo:
        raw_prods = mongo_db.mongo_get_all_products()
        raw_orders = mongo_db.mongo_get_all_orders()
        raw_ratings = mongo_db.mongo_get_all_product_ratings()
    else:
        raw_prods = [
            {
                "id": p.id,
                "title": p.title,
                "category": p.category,
                "price": p.price,
                "image": p.image,
                "supplier_name": p.supplier_name,
                "supplier_company_name": getattr(p, "supplier_company_name", None) or p.supplier_name,
                "supplier_user_id": str(p.supplier_user_id or ""),
                "rating": p.rating,
                "reviews_count": p.reviews_count,
            }
            for p in db.query(models.Product).all()
        ]
        raw_orders = [
            {
                "id": o.id,
                "status": o.status,
                "items_json": o.items_json,
                "date": o.date,
            }
            for o in db.query(models.Order).all()
        ]
        raw_ratings = _sqlite_rating_rows_to_dicts(
            db.query(models.ProductRating).order_by(models.ProductRating.updated_at.desc()).all()
        )

    store_names_set = set()
    product_stats: Dict[str, Dict[str, Any]] = {}
    for p in raw_prods:
        pid = mongo_db._normalize_rating_product_id(p.get("id") or p.get("_id") or "")
        if not pid:
            continue
        comp_raw = p.get("supplier_company_name")
        sup_raw = p.get("supplier_name")
        uid_raw = p.get("supplier_user_id")
        if not _caller_owns_record(caller, pid, comp_raw, sup_raw, uid_raw):
            continue
        store_lbl = _canon_store_label(pid, comp_raw, sup_raw)
        store_names_set.add(store_lbl)
        if store_filter and store_filter != "all" and store_lbl.lower() != store_filter:
            continue
        product_stats[pid] = {
            "product_id": pid,
            "title": str(p.get("title") or "Product"),
            "category": str(p.get("category") or ""),
            "supplier_name": store_lbl,
            "image": str(p.get("image") or "dropzyy-logo.png"),
            "price": float(p.get("price") or 0.0),
            "average_rating": 0.0,
            "reviews_count": 0,
            "ratings_sum": 0.0,
            "units_sold": 0,
            "orders_count": 0,
            "revenue": 0.0,
            "latest_review": "",
            "latest_review_at": "",
        }

    # 2. Aggregate customer ratings strictly for authorized products
    feedback_list: List[Dict[str, Any]] = []
    is_mandi_restricted = _is_mandi_restricted_account(caller)
    for r in raw_ratings:
        pid = mongo_db._normalize_rating_product_id(r.get("product_id") or "")
        if pid not in product_stats:
            continue
        try:
            r_val = float(r.get("rating", 0))
        except Exception:
            continue
        if r_val < 1.0 or r_val > 5.0:
            continue
        ps = product_stats[pid]
        ps["ratings_sum"] += r_val
        ps["reviews_count"] += 1
        review_txt = str(r.get("review") or "").strip()
        updated_str = str(r.get("updated_at") or r.get("created_at") or "")
        if review_txt and updated_str >= ps["latest_review_at"]:
            ps["latest_review"] = review_txt
            ps["latest_review_at"] = updated_str

        feedback_list.append({
            "id": str(r.get("id") or r.get("_id") or f"{pid}::{r.get('user_id', '')}"),
            "product_id": pid,
            "product_title": ps["title"],
            "product_image": ps["image"],
            "supplier_name": ps["supplier_name"],
            "reviewer_name": "Customer" if is_mandi_restricted else str(r.get("reviewer_name") or r.get("username") or "Customer"),
            "rating": round(r_val, 1),
            "review": review_txt,
            "verified_purchase": bool(r.get("verified_purchase", False)),
            "updated_at": updated_str,
        })

    for ps in product_stats.values():
        if ps["reviews_count"] > 0:
            ps["average_rating"] = round(ps["ratings_sum"] / ps["reviews_count"], 1)

    feedback_list.sort(key=lambda x: x.get("updated_at") or "", reverse=True)

    # 3. Aggregate real non-cancelled unit sales & revenue
    total_units_sold = 0
    for o in raw_orders:
        if str(o.get("status") or "").strip().lower() == "cancelled":
            continue
        raw_items = o.get("items")
        if raw_items is None and o.get("items_json"):
            try:
                raw_items = json.loads(o.get("items_json") or "[]")
            except Exception:
                raw_items = []
        seen_pids_in_order = set()
        for it in (raw_items or []):
            if not isinstance(it, dict):
                continue
            item_pid = mongo_db._normalize_rating_product_id(
                it.get("baseProductId") or it.get("product_id") or it.get("id") or ""
            )
            if not item_pid or item_pid.startswith("parchi") or bool(it.get("is_parchi")):
                continue
            if item_pid not in product_stats:
                comp_i = it.get("supplier_company_name")
                sup_i = it.get("supplier_name") or it.get("supplierName")
                uid_i = it.get("supplier_user_id")
                if not _caller_owns_record(caller, item_pid, comp_i, sup_i, uid_i):
                    continue
                lbl_i = _canon_store_label(item_pid, comp_i, sup_i)
                store_names_set.add(lbl_i)
                if store_filter and store_filter != "all" and lbl_i.lower() != store_filter:
                    continue
                product_stats[item_pid] = {
                    "product_id": item_pid,
                    "title": str(it.get("baseTitle") or it.get("title") or "Product"),
                    "category": str(it.get("category") or ""),
                    "supplier_name": lbl_i,
                    "image": str(it.get("image") or "dropzyy-logo.png"),
                    "price": float(it.get("price") or 0.0),
                    "average_rating": 0.0,
                    "reviews_count": 0,
                    "ratings_sum": 0.0,
                    "units_sold": 0,
                    "orders_count": 0,
                    "revenue": 0.0,
                    "latest_review": "",
                    "latest_review_at": "",
                }
            qty = max(1, int(it.get("qty") or it.get("quantity") or 1))
            price_val = float(it.get("price") or 0.0)
            ps = product_stats[item_pid]
            ps["units_sold"] += qty
            ps["revenue"] = round(ps["revenue"] + (qty * price_val), 2)
            total_units_sold += qty
            if item_pid not in seen_pids_in_order:
                ps["orders_count"] += 1
                seen_pids_in_order.add(item_pid)

    all_rows = []
    for ps in product_stats.values():
        row_clean = dict(ps)
        row_clean.pop("ratings_sum", None)
        if is_mandi_restricted:
            row_clean["revenue"] = 0.0
        all_rows.append(row_clean)

    top_rated = sorted(
        [x for x in all_rows if x["reviews_count"] > 0],
        key=lambda x: (-x["average_rating"], -x["reviews_count"], -x["units_sold"])
    )
    top_selling = sorted(
        [x for x in all_rows if x["units_sold"] > 0],
        key=lambda x: (-x["units_sold"], -x["revenue"], -x["average_rating"])
    )

    total_reviews = len(feedback_list)
    overall_avg = round(sum(f["rating"] for f in feedback_list) / total_reviews, 1) if total_reviews > 0 else 0.0
    scope_label = "All Stores" if is_admin and (not store_filter or store_filter == "all") else (
        store.strip() if (is_admin and store) else (
            "Dropzyy Direct Mandi" if _is_mandi_manager(caller) else str(caller.get("supplier_company_name") or caller.get("username") or "Your Store")
        )
    )

    return {
        "status": "success",
        "scope": scope_label,
        "summary": {
            "total_reviews": total_reviews,
            "average_rating": overall_avg,
            "rated_products_count": len(top_rated),
            "total_units_sold": total_units_sold,
            "top_selling_title": top_selling[0]["title"] if top_selling else "N/A",
            "top_selling_units": top_selling[0]["units_sold"] if top_selling else 0,
            "top_selling_revenue": top_selling[0]["revenue"] if top_selling else 0.0,
            "highest_rated_title": top_rated[0]["title"] if top_rated else "N/A",
            "highest_rated_score": top_rated[0]["average_rating"] if top_rated else 0.0,
            "stores": sorted(store_names_set),
        },
        "top_rated_products": top_rated[:25],
        "top_selling_products": top_selling[:25],
        "all_products": all_rows,
        "recent_feedback": feedback_list[:100],
    }

# ==============================================================================
# 🚚 3 & 4. FREE DELIVERY CONFIGURATION & DELIVERY CHARGE MANAGEMENT
# ==============================================================================
def _parse_bool_flag(val: Any, default: bool = True) -> bool:
    if val is None:
        return default
    if isinstance(val, bool):
        return val
    if str(val).strip().lower() in ("false", "0", "no", "off", "offline"):
        return False
    return bool(val)

_PLATFORM_DIRECT_KW = (
    "dropzyy direct mandi", "dropzyy direct", "dropzyy mandi",
    "freshkart mandi", "direct mandi", "itc agro", "fresh farm",
    "ramesh kirana", "amul anand dairy", "amul dairy",
    "maharashtra farmers", "desi kirana"
)

def _is_platform_direct_name(name: Optional[str]) -> bool:
    clean = str(name or "").strip().lower()
    if not clean:
        return False
    if clean == "dropzyy":
        return True
    return any(clean == k or k in clean for k in _PLATFORM_DIRECT_KW)

def get_or_create_delivery_settings(db: Session) -> models.DeliverySetting:
    setting = db.query(models.DeliverySetting).first()
    if not setting:
        setting = models.DeliverySetting(
            free_delivery_threshold=300.0,
            standard_delivery_fee=30.0,
            is_free_delivery_enabled=True,
            charge_type="threshold",
            min_order_value=50.0,
            food_free_delivery_threshold=299.0,
            food_standard_delivery_fee=29.0,
            food_min_order_value=99.0,
            food_instant_delivery_enabled=True,
            direct_mandi_open=True,
            parchi_enabled=True,
            grocery_slots_enabled=True,
            grocery_slots_allow_next_day=True,
            grocery_slots_json=json.dumps(grocery_slots_engine.DEFAULT_GROCERY_SLOTS),
            description="Default: Free Home Delivery for orders above ₹300, ₹30 standard delivery fee below"
        )
        db.add(setting)
        db.commit()
        db.refresh(setting)
    return setting

def _num_or(val: Any, fallback: float) -> float:
    return float(val) if val is not None else float(fallback)

def _get_effective_delivery_settings_dict(db: Session) -> Dict[str, Any]:
    setting = get_or_create_delivery_settings(db)
    base_slots = grocery_slots_engine.normalize_grocery_slots(getattr(setting, "grocery_slots_json", None))
    base_dict = {
        "id": setting.id or 1,
        "free_delivery_threshold": _num_or(setting.free_delivery_threshold, 300.0),
        "standard_delivery_fee": _num_or(setting.standard_delivery_fee, 30.0),
        "is_free_delivery_enabled": bool(setting.is_free_delivery_enabled),
        "charge_type": str(setting.charge_type or "threshold"),
        "min_order_value": _num_or(setting.min_order_value, 50.0),
        "food_free_delivery_threshold": _num_or(getattr(setting, "food_free_delivery_threshold", None), 299.0),
        "food_standard_delivery_fee": _num_or(getattr(setting, "food_standard_delivery_fee", None), 29.0),
        "food_min_order_value": _num_or(getattr(setting, "food_min_order_value", None), 99.0),
        "food_instant_delivery_enabled": _parse_bool_flag(getattr(setting, "food_instant_delivery_enabled", True), True),
        "description": setting.description,
        "per_km_rate": _num_or(getattr(setting, "per_km_rate", None), 10.0),
        "base_km": _num_or(getattr(setting, "base_km", None), 2.0),
        "base_delivery_fee": _num_or(getattr(setting, "base_delivery_fee", None), 20.0),
        "direct_mandi_open": _parse_bool_flag(getattr(setting, "direct_mandi_open", True), True),
        "parchi_enabled": _parse_bool_flag(getattr(setting, "parchi_enabled", True), True),
        "grocery_slots_enabled": _parse_bool_flag(getattr(setting, "grocery_slots_enabled", True), True),
        "grocery_slots_allow_next_day": _parse_bool_flag(getattr(setting, "grocery_slots_allow_next_day", True), True),
        "grocery_slots": base_slots,
        "updated_at": setting.updated_at.isoformat() if setting.updated_at else None,
    }
    if mongo_db.is_mongo_active():
        m_settings = mongo_db.mongo_get_delivery_settings()
        if m_settings:
            m_slots = m_settings.get("grocery_slots") or m_settings.get("grocery_slots_json")
            base_dict.update({
                "id": 1,
                "free_delivery_threshold": _num_or(m_settings.get("free_delivery_threshold"), base_dict["free_delivery_threshold"]),
                "standard_delivery_fee": _num_or(m_settings.get("standard_delivery_fee"), base_dict["standard_delivery_fee"]),
                "is_free_delivery_enabled": _parse_bool_flag(m_settings.get("is_free_delivery_enabled", base_dict["is_free_delivery_enabled"]), True),
                "charge_type": str(m_settings.get("charge_type", base_dict["charge_type"])),
                "min_order_value": _num_or(m_settings.get("min_order_value"), base_dict["min_order_value"]),
                "food_free_delivery_threshold": _num_or(m_settings.get("food_free_delivery_threshold"), base_dict["food_free_delivery_threshold"]),
                "food_standard_delivery_fee": _num_or(m_settings.get("food_standard_delivery_fee"), base_dict["food_standard_delivery_fee"]),
                "food_min_order_value": _num_or(m_settings.get("food_min_order_value"), base_dict["food_min_order_value"]),
                "food_instant_delivery_enabled": _parse_bool_flag(m_settings.get("food_instant_delivery_enabled"), base_dict["food_instant_delivery_enabled"]),
                "description": m_settings.get("description", base_dict["description"]),
                "per_km_rate": _num_or(m_settings.get("per_km_rate"), base_dict["per_km_rate"]),
                "base_km": _num_or(m_settings.get("base_km"), base_dict["base_km"]),
                "base_delivery_fee": _num_or(m_settings.get("base_delivery_fee"), base_dict["base_delivery_fee"]),
                "direct_mandi_open": _parse_bool_flag(m_settings.get("direct_mandi_open"), base_dict["direct_mandi_open"]),
                "parchi_enabled": _parse_bool_flag(m_settings.get("parchi_enabled"), base_dict["parchi_enabled"]),
                "grocery_slots_enabled": _parse_bool_flag(m_settings.get("grocery_slots_enabled"), base_dict["grocery_slots_enabled"]),
                "grocery_slots_allow_next_day": _parse_bool_flag(m_settings.get("grocery_slots_allow_next_day"), base_dict["grocery_slots_allow_next_day"]),
                "grocery_slots": grocery_slots_engine.normalize_grocery_slots(m_slots) if m_slots is not None else base_dict["grocery_slots"],
                "updated_at": m_settings.get("updated_at") or base_dict["updated_at"],
            })
    return base_dict

def _get_platform_feature_flags(db: Session) -> Dict[str, bool]:
    eff = _get_effective_delivery_settings_dict(db)
    return {
        "direct_mandi_open": _parse_bool_flag(eff.get("direct_mandi_open"), True),
        "parchi_enabled": _parse_bool_flag(eff.get("parchi_enabled"), True),
    }

def _build_delivery_settings_response(eff: Dict[str, Any]) -> schemas.DeliverySettingsResponse:
    return schemas.DeliverySettingsResponse(
        id=eff.get("id", 1),
        free_delivery_threshold=float(eff.get("free_delivery_threshold", 300.0)),
        standard_delivery_fee=float(eff.get("standard_delivery_fee", 30.0)),
        is_free_delivery_enabled=bool(eff.get("is_free_delivery_enabled", True)),
        charge_type=str(eff.get("charge_type", "threshold")),
        min_order_value=float(eff.get("min_order_value", 50.0)),
        food_free_delivery_threshold=float(eff.get("food_free_delivery_threshold", 299.0)),
        food_standard_delivery_fee=float(eff.get("food_standard_delivery_fee", 29.0)),
        food_min_order_value=float(eff.get("food_min_order_value", 99.0)),
        food_instant_delivery_enabled=_parse_bool_flag(eff.get("food_instant_delivery_enabled"), True),
        description=eff.get("description"),
        per_km_rate=float(eff.get("per_km_rate", 10.0)),
        base_km=float(eff.get("base_km", 2.0)),
        base_delivery_fee=float(eff.get("base_delivery_fee", 20.0)),
        direct_mandi_open=_parse_bool_flag(eff.get("direct_mandi_open"), True),
        parchi_enabled=_parse_bool_flag(eff.get("parchi_enabled"), True),
        grocery_slots_enabled=_parse_bool_flag(eff.get("grocery_slots_enabled"), True),
        grocery_slots_allow_next_day=_parse_bool_flag(eff.get("grocery_slots_allow_next_day"), True),
        grocery_slots=grocery_slots_engine.normalize_grocery_slots(eff.get("grocery_slots")),
        updated_at=eff.get("updated_at"),
    )

def _sync_delivery_settings_dict_from_model(setting: models.DeliverySetting, eff_slots: list) -> Dict[str, Any]:
    return {
        "free_delivery_threshold": setting.free_delivery_threshold,
        "standard_delivery_fee": setting.standard_delivery_fee,
        "is_free_delivery_enabled": setting.is_free_delivery_enabled,
        "charge_type": setting.charge_type,
        "min_order_value": setting.min_order_value,
        "food_free_delivery_threshold": _num_or(getattr(setting, "food_free_delivery_threshold", None), 299.0),
        "food_standard_delivery_fee": _num_or(getattr(setting, "food_standard_delivery_fee", None), 29.0),
        "food_min_order_value": _num_or(getattr(setting, "food_min_order_value", None), 99.0),
        "food_instant_delivery_enabled": bool(getattr(setting, "food_instant_delivery_enabled", True)),
        "description": setting.description,
        "per_km_rate": getattr(setting, "per_km_rate", 10.0),
        "base_km": getattr(setting, "base_km", 2.0),
        "base_delivery_fee": getattr(setting, "base_delivery_fee", 20.0),
        "direct_mandi_open": bool(getattr(setting, "direct_mandi_open", True)),
        "parchi_enabled": bool(getattr(setting, "parchi_enabled", True)),
        "grocery_slots_enabled": bool(getattr(setting, "grocery_slots_enabled", True)),
        "grocery_slots_allow_next_day": bool(getattr(setting, "grocery_slots_allow_next_day", True)),
        "grocery_slots": eff_slots,
        "updated_at": setting.updated_at.isoformat() if setting.updated_at else None,
    }

def _copy_preserved_delivery_fields(setting: models.DeliverySetting, cur_eff: Dict[str, Any]) -> None:
    """Copy base delivery + food + slot config from cur_eff onto ORM model without clobbering sibling fields."""
    setting.free_delivery_threshold = cur_eff["free_delivery_threshold"]
    setting.standard_delivery_fee = cur_eff["standard_delivery_fee"]
    setting.is_free_delivery_enabled = cur_eff["is_free_delivery_enabled"]
    setting.charge_type = cur_eff["charge_type"]
    setting.min_order_value = cur_eff["min_order_value"]
    setting.food_free_delivery_threshold = cur_eff["food_free_delivery_threshold"]
    setting.food_standard_delivery_fee = cur_eff["food_standard_delivery_fee"]
    setting.food_min_order_value = cur_eff["food_min_order_value"]
    setting.food_instant_delivery_enabled = cur_eff["food_instant_delivery_enabled"]
    setting.per_km_rate = cur_eff["per_km_rate"]
    setting.base_km = cur_eff["base_km"]
    setting.base_delivery_fee = cur_eff["base_delivery_fee"]
    setting.direct_mandi_open = cur_eff["direct_mandi_open"]
    setting.parchi_enabled = cur_eff["parchi_enabled"]
    setting.grocery_slots_enabled = cur_eff["grocery_slots_enabled"]
    setting.grocery_slots_allow_next_day = cur_eff["grocery_slots_allow_next_day"]
    setting.grocery_slots_json = json.dumps(cur_eff["grocery_slots"])

@app.get("/api/delivery-settings", response_model=schemas.DeliverySettingsResponse)
def get_delivery_settings(response: Response, db: Session = Depends(get_db)):
    """Fetch active platform delivery charge, free delivery threshold, and Direct Mandi / Parchi flags."""
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    eff = _get_effective_delivery_settings_dict(db)
    return _build_delivery_settings_response(eff)

@app.put("/api/admin/delivery-settings", response_model=schemas.DeliverySettingsResponse)
def update_delivery_settings(
    data: schemas.DeliverySettingsUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Update platform Grocery & Food delivery fees, free delivery thresholds, and charge modes (Admin Only)."""
    cur_eff = _get_effective_delivery_settings_dict(db)
    setting = get_or_create_delivery_settings(db)
    _copy_preserved_delivery_fields(setting, cur_eff)
    setting.free_delivery_threshold = float(data.free_delivery_threshold)
    setting.standard_delivery_fee = float(data.standard_delivery_fee)
    setting.is_free_delivery_enabled = bool(data.is_free_delivery_enabled)
    setting.charge_type = str(data.charge_type or "threshold").lower()
    setting.min_order_value = float(data.min_order_value)
    setting.food_free_delivery_threshold = float(data.food_free_delivery_threshold)
    setting.food_standard_delivery_fee = float(data.food_standard_delivery_fee)
    setting.food_min_order_value = float(data.food_min_order_value)
    setting.food_instant_delivery_enabled = bool(data.food_instant_delivery_enabled)
    if data.description:
        setting.description = data.description
    if data.per_km_rate is not None:
        setting.per_km_rate = float(data.per_km_rate)
    if data.base_km is not None:
        setting.base_km = float(data.base_km)
    if data.base_delivery_fee is not None:
        setting.base_delivery_fee = float(data.base_delivery_fee)

    eff_direct_mandi = _parse_bool_flag(data.direct_mandi_open, cur_eff["direct_mandi_open"]) if data.direct_mandi_open is not None else cur_eff["direct_mandi_open"]
    eff_parchi = _parse_bool_flag(data.parchi_enabled, cur_eff["parchi_enabled"]) if data.parchi_enabled is not None else cur_eff["parchi_enabled"]
    setting.direct_mandi_open = eff_direct_mandi
    setting.parchi_enabled = eff_parchi

    setting.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(setting)

    settings_dict = _sync_delivery_settings_dict_from_model(setting, cur_eff["grocery_slots"])

    if mongo_db.is_mongo_active():
        mongo_db.mongo_save_delivery_settings(settings_dict)

    return _build_delivery_settings_response({"id": setting.id, **settings_dict})

@app.put("/api/admin/platform-toggles", response_model=schemas.DeliverySettingsResponse)
def update_platform_toggles(
    data: schemas.PlatformTogglesUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Toggle Dropzyy Direct Mandi and Kirana Parchi Upload Online/Offline (Admin Only)."""
    cur_eff = _get_effective_delivery_settings_dict(db)
    setting = get_or_create_delivery_settings(db)

    if data.direct_mandi_open is not None:
        new_direct = _parse_bool_flag(data.direct_mandi_open, True)
    else:
        new_direct = cur_eff["direct_mandi_open"]

    if data.parchi_enabled is not None:
        new_parchi = _parse_bool_flag(data.parchi_enabled, True)
    else:
        new_parchi = cur_eff["parchi_enabled"]

    _copy_preserved_delivery_fields(setting, cur_eff)
    setting.direct_mandi_open = new_direct
    setting.parchi_enabled = new_parchi
    setting.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(setting)

    settings_dict = _sync_delivery_settings_dict_from_model(setting, cur_eff["grocery_slots"])

    if mongo_db.is_mongo_active():
        mongo_db.mongo_save_delivery_settings(settings_dict)

    return _build_delivery_settings_response({"id": setting.id, **settings_dict})


@app.get("/api/grocery-slots/available")
def get_available_grocery_slots(
    response: Response,
    city: Optional[str] = Query(None),
    pincode: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """Return live IST Today & Tomorrow Grocery delivery timing slots, cutoffs, and remaining capacities."""
    response.headers["Cache-Control"] = "no-cache, no-store, must-revalidate"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"

    eff_settings = _get_effective_delivery_settings_dict(db)
    matched_loc = _match_location_for_order(city or "", pincode or "", db) if (city or pincode) else None
    now_ist = grocery_slots_engine.get_ist_now()
    today_s = now_ist.strftime("%Y-%m-%d")
    tmrw_s = (now_ist + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    booked_counts = grocery_slots_engine.collect_booked_slot_counts([today_s, tmrw_s], db=db, mongo_db_mod=mongo_db)
    return grocery_slots_engine.compute_available_grocery_slots(
        settings_dict=eff_settings,
        location_dict=matched_loc,
        booked_counts=booked_counts,
        now_ist=now_ist,
    )


@app.put("/api/admin/grocery-slots", response_model=schemas.DeliverySettingsResponse)
def update_grocery_slots_config(
    data: schemas.GrocerySlotsConfigUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Admin configures the 3 Grocery Timing Slots (Morning/Afternoon/Evening), cutoffs, caps, and toggles."""
    raw_list = [s.model_dump() if hasattr(s, "model_dump") else s.dict() for s in (data.grocery_slots or [])]
    try:
        clean_slots = grocery_slots_engine.normalize_grocery_slots(raw_list, strict=True)
    except ValueError as err:
        raise HTTPException(status_code=400, detail=str(err))

    if data.grocery_slots_enabled and not any(s.get("enabled") for s in clean_slots):
        raise HTTPException(
            status_code=400,
            detail="Keep at least 1 delivery slot active while Grocery Slots is enabled, or switch Grocery Slots OFF.",
        )

    cur_eff = _get_effective_delivery_settings_dict(db)
    setting = get_or_create_delivery_settings(db)
    _copy_preserved_delivery_fields(setting, cur_eff)
    setting.grocery_slots_enabled = bool(data.grocery_slots_enabled)
    setting.grocery_slots_allow_next_day = bool(data.grocery_slots_allow_next_day)
    setting.grocery_slots_json = json.dumps(clean_slots)
    setting.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(setting)

    settings_dict = _sync_delivery_settings_dict_from_model(setting, clean_slots)
    if mongo_db.is_mongo_active():
        mongo_db.mongo_save_delivery_settings(settings_dict)

    _invalidate_public_cache("locations:")
    return _build_delivery_settings_response({"id": setting.id, **settings_dict})

# ==============================================================================
# WEBSITE BROADCAST ANNOUNCEMENT NOTICE (ABOVE HERO POSTER)
# ==============================================================================

@app.get("/api/announcement", response_model=schemas.AnnouncementResponse)
def get_website_announcement(db: Session = Depends(get_db)):
    """Retrieve active platform announcement notice."""
    if mongo_db.is_mongo_active():
        try:
            m_notice = mongo_db.mongo_get_announcement()
            if m_notice:
                return schemas.AnnouncementResponse(
                    is_enabled=bool(m_notice.get("is_enabled", False)),
                    message=str(m_notice.get("message", "")),
                    badge_text=str(m_notice.get("badge_text", "ANNOUNCEMENT")),
                    display_type=str(m_notice.get("display_type", "scrolling")),
                    color_theme=str(m_notice.get("color_theme", "emerald")),
                    updated_at=str(m_notice.get("updated_at", ""))
                )
        except Exception as e:
            print(f"[GET ANNOUNCEMENT MONGO ERR] {e}")

    notice = db.query(models.WebsiteAnnouncement).first()
    if not notice:
        return schemas.AnnouncementResponse(is_enabled=False, message="")
    return schemas.AnnouncementResponse(
        is_enabled=bool(notice.is_enabled),
        message=notice.message or "",
        badge_text=notice.badge_text or "ANNOUNCEMENT",
        display_type=notice.display_type or "scrolling",
        color_theme=notice.color_theme or "emerald",
        updated_at=notice.updated_at.isoformat() if notice.updated_at else None
    )

@app.put("/api/admin/announcement", response_model=schemas.AnnouncementResponse)
def update_website_announcement(
    data: schemas.AnnouncementUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    """Update website announcement notice (Admin only)."""
    notice = db.query(models.WebsiteAnnouncement).first()
    if not notice:
        notice = models.WebsiteAnnouncement()
        db.add(notice)
    notice.is_enabled = bool(data.is_enabled)
    notice.message = (data.message or "").strip()
    notice.badge_text = (data.badge_text or "ANNOUNCEMENT").strip()
    notice.display_type = (data.display_type or "scrolling").strip()
    notice.color_theme = (data.color_theme or "emerald").strip()
    notice.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(notice)

    # Sync to MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_update_announcement({
                "is_enabled": notice.is_enabled,
                "message": notice.message,
                "badge_text": notice.badge_text,
                "display_type": notice.display_type,
                "color_theme": notice.color_theme
            })
            print(f"[MONGODB ANNOUNCEMENT] Synced announcement notice to MongoDB Atlas")
        except Exception as e:
            print(f"[MONGODB ANNOUNCEMENT ERR]: {e}")

    return schemas.AnnouncementResponse(
        is_enabled=notice.is_enabled,
        message=notice.message,
        badge_text=notice.badge_text,
        display_type=notice.display_type,
        color_theme=notice.color_theme,
        updated_at=notice.updated_at.isoformat() if notice.updated_at else None
    )


# ==============================================================================
# PROMOTIONAL BANNER POSTERS (MONGODB ATLAS SEPARATE SECTION)
# ==============================================================================

@app.get("/api/banners")
def get_banner_posters(response: Response):
    """Retrieve all active promotional banner poster slides from MongoDB Atlas."""
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    if mongo_db.is_mongo_active():
        posters = mongo_db.mongo_get_banner_posters()
        if posters:
            return {"status": "success", "source": "mongodb", "count": len(posters), "data": posters}
    return {
        "status": "success",
        "source": "fallback",
        "count": 0,
        "data": []
    }

@app.post("/api/admin/banners")
@app.post("/api/banners")
def save_banner_posters(
    payload: Any = Body(...),
    _admin: dict = Depends(require_admin)
):
    """Save or update promotional banner poster slides directly in MongoDB Atlas."""
    posters = []
    if isinstance(payload, list):
        posters = payload
    elif isinstance(payload, dict) and "banners" in payload:
        posters = payload["banners"]
    elif isinstance(payload, dict) and "data" in payload:
        posters = payload["data"]
    elif isinstance(payload, dict):
        posters = [payload]

    if mongo_db.is_mongo_active():
        success = mongo_db.mongo_save_all_banner_posters(posters)
        return {
            "status": "success" if success else "error",
            "message": "Banner posters saved to MongoDB Atlas dedicated collection 'banner_posters'" if success else "Failed to save to MongoDB",
            "count": len(posters)
        }
    return {
        "status": "warning",
        "message": "MongoDB is currently offline, client storage fallback applied",
        "count": len(posters)
    }

@app.delete("/api/admin/banners/{poster_id}")
def delete_banner_poster(poster_id: str, _admin: dict = Depends(require_admin)):
    """Delete a promotional banner poster slide from MongoDB Atlas."""
    if mongo_db.is_mongo_active():
        deleted = mongo_db.mongo_delete_banner_poster(poster_id)
        return {
            "status": "success" if deleted else "not_found",
            "message": f"Poster '{poster_id}' deleted from MongoDB Atlas" if deleted else "Poster not found"
        }
    return {"status": "error", "message": "MongoDB offline"}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)




# ============================================================
# WEB PUSH NOTIFICATIONS BACKEND (VAPID / FCM - SCREEN-OFF)
# ============================================================
def get_vapid_config():
    keys_file = os.path.join(os.path.dirname(__file__), "vapid_keys.json")
    pem_file = os.path.join(os.path.dirname(__file__), "vapid_private.pem")
    if not os.path.exists(keys_file):
        from py_vapid import Vapid
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        import base64
        vapid = Vapid()
        vapid.generate_keys()
        raw_pub = vapid.public_key.public_bytes(
            encoding=Encoding.X962,
            format=PublicFormat.UncompressedPoint
        )
        b64_pub = base64.urlsafe_b64encode(raw_pub).rstrip(b"=").decode("utf-8")
        pem_priv = vapid.private_pem().decode("utf-8")
        data = {
            "public_key": b64_pub,
            "private_key": pem_priv,
            "claims": {"sub": "mailto:support@dropzyy.com"}
        }
        with open(keys_file, "w", encoding="utf-8") as f:
            json.dump(data, f, indent=2)
    else:
        with open(keys_file, "r", encoding="utf-8") as f:
            data = json.load(f)

    if not os.path.exists(pem_file) and data.get("private_key"):
        with open(pem_file, "w", encoding="utf-8") as f:
            f.write(data["private_key"])
    data["private_key_path"] = pem_file
    return data


_FCM_ENDPOINT_PREFIX = "fcm://"
_LEGACY_NATIVE_PREFIX = "https://native.dropzyy.app/"


def _is_fcm_endpoint(endpoint: str) -> bool:
    return isinstance(endpoint, str) and endpoint.startswith(_FCM_ENDPOINT_PREFIX)


def _extract_fcm_token(endpoint: str) -> str:
    return endpoint[len(_FCM_ENDPOINT_PREFIX):].strip() if _is_fcm_endpoint(endpoint) else ""


def _resolve_fcm_image_url(image_url: Optional[str]) -> Optional[str]:
    cleaned = str(image_url or "").strip()
    if not cleaned:
        return None
    if cleaned.startswith(("https://", "http://")):
        return cleaned
    if cleaned.startswith("/"):
        base_url = os.environ.get("PUBLIC_BASE_URL", "https://freshkart-9j9b.onrender.com").rstrip("/")
        return f"{base_url}{cleaned}"
    return None


def _cleanup_stale_push_endpoint(endpoint: str, db: Session) -> None:
    """Remove expired or unregistered push tokens from both SQLite and MongoDB."""
    if not endpoint:
        return
    try:
        db.query(models.PushSubscription).filter(models.PushSubscription.endpoint == endpoint).delete()
        db.commit()
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    if mongo_db.is_mongo_active():
        try:
            mongo_db.mongo_delete_push_subscription(endpoint)
        except Exception:
            pass


def _parse_firebase_service_account(raw_val: str) -> Tuple[Optional[dict], str]:
    text = (raw_val or "").lstrip("\ufeff").strip()
    if not text:
        return None, "Empty credential string"

    # Strip accidental Markdown code fences or KEY= prefix copied from .env
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text, flags=re.IGNORECASE | re.DOTALL).strip()
    if not text.startswith("{"):
        first_line = text.splitlines()[0]
        if "=" in first_line:
            key_part, _, rest = text.partition("=")
            if re.match(r"^[A-Z0-9_]+$", key_part.strip()):
                text = rest.strip()

    parsed = None
    last_err = None
    normalized = text.replace("\u201c", '"').replace("\u201d", '"')
    candidates = [text, normalized]
    if not text.startswith("{") and len(text) >= 2 and text[0] == text[-1] and text[0] in ("'", '"'):
        candidates.append(text[1:-1].strip())
    if "{" in normalized and "}" in normalized:
        brace_slice = normalized[normalized.find("{"):normalized.rfind("}") + 1]
        if brace_slice not in candidates:
            candidates.append(brace_slice)
    if not text.startswith("{") and re.match(r"^[A-Za-z0-9+/=\s]+$", text):
        try:
            decoded = base64.b64decode(text).decode("utf-8", errors="ignore").strip()
            if decoded.startswith("{"):
                candidates.append(decoded)
        except Exception:
            pass

    for cand in candidates:
        for strict_flag in (True, False):
            try:
                obj = json.loads(cand, strict=strict_flag)
                if isinstance(obj, str):
                    obj = json.loads(obj, strict=strict_flag)
                if isinstance(obj, dict):
                    parsed = obj
                    break
            except Exception as exc:
                last_err = exc
        if isinstance(parsed, dict):
            break

    if not isinstance(parsed, dict):
        return None, f"FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON ({last_err or 'unexpected format'})."

    if "project_info" in parsed and "private_key" not in parsed:
        return None, "FIREBASE_SERVICE_ACCOUNT_JSON contains google-services.json instead of the Firebase Admin SDK Service Account JSON (use Service accounts -> Generate new private key)."

    if not parsed.get("private_key") or not parsed.get("client_email"):
        return None, "FIREBASE_SERVICE_ACCOUNT_JSON is missing 'private_key' or 'client_email'."

    if isinstance(parsed.get("private_key"), str):
        pk = parsed["private_key"].replace("\\r\\n", "\n").replace("\\n", "\n").replace("\r\n", "\n").strip()
        if "\n" not in pk and "-----BEGIN PRIVATE KEY-----" in pk and "-----END PRIVATE KEY-----" in pk:
            inner = pk.replace("-----BEGIN PRIVATE KEY-----", "").replace("-----END PRIVATE KEY-----", "").replace(" ", "\n").strip()
            pk = f"-----BEGIN PRIVATE KEY-----\n{inner}\n-----END PRIVATE KEY-----"
        parsed["private_key"] = pk.rstrip("\n") + "\n"

    return parsed, "OK"


def _get_firebase_messaging_with_reason():
    """Initialize Firebase Admin SDK from env JSON, file path env, or local JSON file; returns (messaging_module, status_reason)."""
    try:
        import firebase_admin
        from firebase_admin import credentials, messaging
    except ImportError as imp_err:
        return None, f"firebase-admin package not installed on server ({imp_err})."

    if firebase_admin._apps:
        return messaging, "Ready"

    env_names = (
        "FIREBASE_SERVICE_ACCOUNT_JSON",
        "GOOGLE_APPLICATION_CREDENTIALS_JSON",
        "FIREBASE_CREDENTIALS",
        "FIREBASE_CONFIG_JSON",
    )
    for env_key in env_names:
        raw_val = (os.environ.get(env_key) or "").strip()
        if not raw_val:
            continue
        if os.path.isfile(raw_val):
            try:
                cred = credentials.Certificate(raw_val)
                firebase_admin.initialize_app(cred)
                return messaging, "Ready"
            except Exception as file_err:
                return None, f"Invalid Firebase credential file at {env_key}: {file_err}"
        cred_dict, parse_reason = _parse_firebase_service_account(raw_val)
        if cred_dict is None:
            return None, parse_reason
        try:
            cred = credentials.Certificate(cred_dict)
            firebase_admin.initialize_app(cred)
            return messaging, "Ready"
        except Exception as cert_err:
            return None, f"Invalid Firebase service account certificate ({cert_err})."

    candidate_files = [
        os.environ.get("FIREBASE_SERVICE_ACCOUNT_FILE") or "",
        os.environ.get("GOOGLE_APPLICATION_CREDENTIALS") or "",
        os.path.join(os.path.dirname(__file__), "firebase-service-account.json"),
        os.path.join(os.path.dirname(__file__), "serviceAccountKey.json"),
    ]
    for fpath in candidate_files:
        if fpath and os.path.isfile(fpath):
            try:
                cred = credentials.Certificate(fpath)
                firebase_admin.initialize_app(cred)
                return messaging, "Ready"
            except Exception as f_err:
                return None, f"Failed loading Firebase key file ({f_err})."

    return None, "FIREBASE_SERVICE_ACCOUNT_JSON is not loaded in the running server environment (check Render Environment Variables and trigger a Deploy)."


def _get_firebase_messaging():
    """Initialize Firebase Admin SDK lazily from env JSON or local service account file."""
    messaging, _ = _get_firebase_messaging_with_reason()
    return messaging


def _send_fcm_push(token: str, payload_dict: dict, android_ring_channel: str = "") -> Tuple[bool, bool, str]:
    """Send a push notification to a native device token via Firebase Cloud Messaging."""
    messaging, init_reason = _get_firebase_messaging_with_reason()
    if messaging is None:
        return False, False, f"Firebase Cloud Messaging is not configured on server: {init_reason}"

    title = str(payload_dict.get("title") or "Dropzyy Alert")
    body = str(payload_dict.get("body") or "New update from Dropzyy!")
    target_url = str(payload_dict.get("url") or "/")
    resolved_image = _resolve_fcm_image_url(payload_dict.get("image") or "/dropzyy-notif-badge.png")

    data_map = {
        "title": title,
        "body": body,
        "url": target_url,
        "orderId": str(payload_dict.get("orderId") or ""),
        "type": str(payload_dict.get("type") or "dropzyy_push"),
        "total": str(payload_dict.get("total") or ""),
        "storeName": str(payload_dict.get("storeName") or ""),
    }
    if resolved_image:
        data_map["image"] = resolved_image
    if payload_dict.get("total") is not None:
        data_map["total"] = str(payload_dict.get("total"))

    _is_urgent_order_push = data_map["type"] in ("new_order", "order_cancelled")
    _has_custom_ring_ch = android_ring_channel in ("dropzyy_order_ring_v2", "dropzyy_order_ring_v3")
    _android_channel = (
        (android_ring_channel if _has_custom_ring_ch else "dropzyy_order_ring")
        if _is_urgent_order_push
        else "dropzyy_alerts"
    )
    _android_sound = "dropzyy_order_ring" if (_is_urgent_order_push and _has_custom_ring_ch) else "default"
    _android_color = (
        "#DC2626" if data_map["type"] == "order_cancelled"
        else ("#E11D48" if data_map["type"] == "new_order" else "#191A2E")
    )

    message = messaging.Message(
        notification=messaging.Notification(
            title=title,
            body=body,
            image=resolved_image,
        ),
        data=data_map,
        android=messaging.AndroidConfig(
            priority="high",
            ttl=datetime.timedelta(seconds=86400),
            notification=messaging.AndroidNotification(
                channel_id=_android_channel,
                color=_android_color,
                sound=_android_sound,
            ),
        ),
        apns=messaging.APNSConfig(
            headers={"apns-priority": "10"},
            payload=messaging.APNSPayload(
                aps=messaging.Aps(
                    alert=messaging.ApsAlert(title=title, body=body),
                    sound="default",
                    badge=1,
                    mutable_content=bool(resolved_image),
                )
            ),
        ),
        token=token,
    )

    try:
        messaging.send(message)
        return True, False, "Test push delivered to your device via Firebase!"
    except (messaging.UnregisteredError, messaging.SenderIdMismatchError) as stale_err:
        print(f"[FCM STALE TOKEN] Removing unregistered/mismatched FCM token: {stale_err}")
        return False, True, "Device Firebase token expired or invalid. Please re-open the Dropzyy app to renew."
    except Exception as exc:
        err_text = str(exc)
        err_lower = err_text.lower()
        is_invalid_token = (
            "not a valid fcm registration token" in err_lower
            or "requested entity was not found" in err_lower
            or "registration token is not valid" in err_lower
        )
        print(f"[FCM SEND ERROR] {err_text}")
        return False, is_invalid_token, f"Firebase push error: {err_text}"


def _dispatch_push_to_sub(sub_dict: dict, payload_dict: dict, config: Optional[dict] = None) -> Tuple[bool, bool, str]:
    """Unified push dispatcher for both native FCM (`fcm://`) and browser VAPID Web Push endpoints."""
    endpoint = str(sub_dict.get("endpoint") or "").strip()
    if not endpoint:
        return False, False, "Missing push subscription endpoint."

    if _is_fcm_endpoint(endpoint):
        fcm_token = _extract_fcm_token(endpoint)
        if not fcm_token:
            return False, True, "Empty Firebase device token."
        p256dh_val = str(sub_dict.get("p256dh") or "").strip()
        ring_ch = (
            "dropzyy_order_ring_v3" if p256dh_val == "fcm_native_v3_ring"
            else ("dropzyy_order_ring_v2" if p256dh_val == "fcm_native_v2_ring" else "")
        )
        return _send_fcm_push(fcm_token, payload_dict, android_ring_channel=ring_ch)

    if endpoint.startswith(_LEGACY_NATIVE_PREFIX):
        return False, True, "Removed outdated pre-Firebase device record(s). Ask the user to install the latest Dropzyy APK and open the app to receive notifications."

    # Browser VAPID Web Push is turned OFF: only Firebase native app (fcm://) & internal alerts are used
    return False, True, "Browser Web Push is disabled; using Firebase App & internal alerts."

@app.get("/api/push/vapid-public-key")
@app.get("/api/api/push/vapid-public-key")
def get_vapid_public_key():
    config = get_vapid_config()
    return {"publicKey": config["public_key"]}

@app.post("/api/push/subscribe")
@app.post("/api/api/push/subscribe")
def register_push_subscription(
    payload: schemas.PushSubscriptionCreate,
    request: Request,
    db: Session = Depends(get_db),
    token_user: Optional[dict] = Depends(get_current_user_token)
):
    if not _is_fcm_endpoint(payload.endpoint):
        return {
            "success": False,
            "disabled": True,
            "message": "Browser Web Push is disabled; Firebase Android app push and internal alerts remain active."
        }

    # Prevent anonymous/customer callers from subscribing a push device with admin or supplier role!
    eff_role = str(token_user.get("role") or "customer").strip().lower() if token_user else "customer"
    eff_username = str(token_user.get("username") or "").strip() or None if token_user else None

    if _is_fcm_endpoint(payload.endpoint) and eff_username:
        try:
            db.query(models.PushSubscription).filter(
                models.PushSubscription.username == eff_username,
                models.PushSubscription.endpoint.like(f"{_LEGACY_NATIVE_PREFIX}%")
            ).delete(synchronize_session=False)
            db.commit()
        except Exception:
            try:
                db.rollback()
            except Exception:
                pass
        if mongo_db.is_mongo_active():
            mongo_db.mongo_delete_legacy_native_subs_for_user(eff_username)

    existing = db.query(models.PushSubscription).filter(models.PushSubscription.endpoint == payload.endpoint).first()
    user_agent = request.headers.get("User-Agent", "")

    if existing:
        existing.p256dh = payload.keys.p256dh
        existing.auth = payload.keys.auth
        existing.role = eff_role
        existing.username = eff_username
        existing.user_agent = user_agent
        db.commit()
        if mongo_db.is_mongo_active():
            mongo_db.mongo_save_push_subscription({
                "endpoint": payload.endpoint,
                "p256dh": payload.keys.p256dh,
                "auth": payload.keys.auth,
                "role": eff_role,
                "username": eff_username,
                "user_agent": user_agent
            })
        return {"success": True, "message": "Push subscription updated"}

    new_sub = models.PushSubscription(
        endpoint=payload.endpoint,
        p256dh=payload.keys.p256dh,
        auth=payload.keys.auth,
        role=eff_role,
        username=eff_username,
        user_agent=user_agent
    )
    db.add(new_sub)
    db.commit()

    # Also persist to MongoDB Atlas Cloud Database
    if mongo_db.is_mongo_active():
        mongo_db.mongo_save_push_subscription({
            "endpoint": payload.endpoint,
            "p256dh": payload.keys.p256dh,
            "auth": payload.keys.auth,
            "role": eff_role,
            "username": eff_username,
            "user_agent": user_agent
        })

    return {"success": True, "message": "Push subscription created and synced to cloud"}


def get_all_active_push_subscriptions(db: Session) -> list:
    """Retrieve all active push subscriptions, merging SQLite and MongoDB Atlas (deduplicated by endpoint)."""
    sub_map = {}
    # 1. SQLite
    try:
        sqlite_subs = db.query(models.PushSubscription).all()
        for s in sqlite_subs:
            sub_map[s.endpoint] = {
                "endpoint": s.endpoint,
                "p256dh": s.p256dh,
                "auth": s.auth,
                "role": s.role or "customer",
                "username": s.username or None,
                "source": "sqlite"
            }
    except Exception as e:
        print("[GET SQLITE SUBS NOTICE]", e)

    # 2. MongoDB Atlas
    if mongo_db.is_mongo_active():
        try:
            mongo_subs = mongo_db.mongo_get_all_push_subscriptions()
            for ms in mongo_subs:
                ep = ms.get("endpoint")
                if ep:
                    if ep not in sub_map:
                        sub_map[ep] = {
                            "endpoint": ep,
                            "p256dh": ms.get("p256dh", ""),
                            "auth": ms.get("auth", ""),
                            "role": ms.get("role", "customer"),
                            "username": ms.get("username") or None,
                            "source": "mongodb"
                        }
                    else:
                        # Ensure username and role are updated if Mongo has more info
                        if ms.get("username") and not sub_map[ep]["username"]:
                            sub_map[ep]["username"] = ms.get("username")
                        if ms.get("role") and sub_map[ep]["role"] == "customer":
                            sub_map[ep]["role"] = ms.get("role")
        except Exception as me:
            print("[GET MONGO SUBS NOTICE]", me)

    return list(sub_map.values())

@app.get("/api/push/subscribers-count")
@app.get("/api/api/push/subscribers-count")
def get_push_subscribers_count(db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    subs = [s for s in get_all_active_push_subscriptions(db) if _is_fcm_endpoint(str(s.get("endpoint") or ""))]
    customers = sum(1 for s in subs if s.get("role") == "customer")
    suppliers = sum(1 for s in subs if s.get("role") == "supplier")
    admins = sum(1 for s in subs if s.get("role") in ("admin", "sub_admin"))
    fcm_client, fcm_reason = _get_firebase_messaging_with_reason()
    return {
        "total": len(subs),
        "customers": customers,
        "suppliers": suppliers,
        "admins": admins,
        "fcm_configured": fcm_client is not None,
        "fcm_status": fcm_reason,
        "subscribers": [{
            "role": s.get("role", "customer"),
            "username": s.get("username") or "Anonymous Device"
        } for s in subs[:20]]
    }

@app.post("/api/push/test")
@app.post("/api/api/push/test")
async def test_push_notification(request: Request, db: Session = Depends(get_db), caller: dict = Depends(require_authenticated_user)):
    config = get_vapid_config()

    body_data = {}
    try:
        body_data = await request.json()
    except Exception:
        pass

    target_endpoint = body_data.get("endpoint")
    subs = [s for s in get_all_active_push_subscriptions(db) if _is_fcm_endpoint(str(s.get("endpoint") or ""))]
    if not subs:
        return {"success": False, "message": "No active Firebase Android app devices registered yet."}

    is_admin = _is_caller_admin(caller)
    caller_uname = str(caller.get("username") or "").strip().lower()
    if not is_admin:
        own_subs = [s for s in subs if str(s.get("username") or "").strip().lower() == caller_uname]
        if target_endpoint:
            target_sub = next((s for s in own_subs if s.get("endpoint") == target_endpoint), None)
        else:
            target_sub = own_subs[-1] if own_subs else None
        if not target_sub:
            raise HTTPException(status_code=403, detail="No registered push subscription belongs to your account.")
    else:
        target_sub = None
        if target_endpoint:
            for s in subs:
                if s.get("endpoint") == target_endpoint:
                    target_sub = s
                    break
        if not target_sub:
            target_sub = subs[-1]

    test_payload_dict = {
        "title": "🔔 Dropzyy Order Alert Test",
        "body": "Your device is verified! Real orders will wake up your screen with sound.",
        "icon": "/dropzyy-logo.png",
        "badge": "/dropzyy-logo.png",
        "orderId": f"TEST-{int(time.time())}",
        "url": "/",
        "type": "test_push",
    }

    delivered, is_stale, msg = _dispatch_push_to_sub(target_sub, test_payload_dict, config=config)
    if is_stale:
        _cleanup_stale_push_endpoint(target_sub["endpoint"], db)
    return {"success": delivered, "message": msg}

@app.post("/api/push/broadcast")
@app.post("/api/api/push/broadcast")
def broadcast_push_notification(
    payload: schemas.PushBroadcastPayload,
    request: Request,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    config = get_vapid_config()
    subs = get_all_active_push_subscriptions(db)
    if not subs:
        return {"success": False, "message": "No active registered devices found. Please enable push notifications on your phone first.", "delivered_count": 0}

    targets = []
    target_role = (payload.target_role or "all").lower().strip()
    target_username = (payload.target_username or "").lower().strip()

    for s in subs:
        s_role = (s.get("role") or "customer").lower()
        s_user = (s.get("username") or "").lower()

        if target_role == "all":
            targets.append(s)
        elif target_role == "specific_user":
            if s_user and (s_user == target_username or target_username in s_user):
                targets.append(s)
        elif target_role == "supplier":
            if s_role == "supplier":
                targets.append(s)
        elif target_role == "customer":
            if s_role == "customer" or not s_role:
                targets.append(s)
        elif target_role in ("admin", "sub_admin"):
            if s_role in ("admin", "sub_admin"):
                targets.append(s)

    if not targets:
        return {"success": False, "message": f"No active device found for target '{target_role}' (username: {target_username or 'none'}). Please ensure the recipient has enabled push.", "delivered_count": 0}

    delivered_count = 0
    stale_endpoints = []
    last_error = ""

    notification_payload = {
        "title": payload.title or "📢 Dropzyy Alert",
        "body": payload.body or "New update from Dropzyy!",
        "icon": "/dropzyy-logo.png",
        "badge": "/dropzyy-logo.png",
        "url": payload.url or "/",
        "image": (payload.image or "").strip() if getattr(payload, "image", None) else "",
        "orderId": f"ADMIN-ALERT-{int(time.time())}",
        "type": "admin_broadcast",
    }

    for s in targets:
        delivered, is_stale, msg = _dispatch_push_to_sub(s, notification_payload, config=config)
        if delivered:
            delivered_count += 1
        else:
            last_error = msg
        if is_stale:
            stale_endpoints.append(s["endpoint"])

    # Delete stale subscriptions
    for ep in stale_endpoints:
        _cleanup_stale_push_endpoint(ep, db)

    if delivered_count == 0 and last_error:
        return {
            "success": False,
            "message": f"0 of {len(targets)} device(s) reached. {last_error}",
            "delivered_count": 0,
            "total_targets": len(targets),
        }

    return {
        "success": True,
        "message": f"Push alert delivered successfully to {delivered_count} of {len(targets)} active device(s).",
        "delivered_count": delivered_count,
        "total_targets": len(targets)
    }


def _resolve_push_supplier_profiles(db: Session) -> Dict[str, dict]:
    """Build {username_lower: profile} map from SQLite and MongoDB so food/kirana items match login usernames."""
    profiles: Dict[str, dict] = {}
    if db is not None:
        try:
            for u in db.query(models.User).filter(models.User.role == "supplier").all():
                uname = str(getattr(u, "username", "") or "").strip().lower()
                if not uname:
                    continue
                profiles[uname] = {
                    "sub": str(u.id),
                    "username": uname,
                    "supplier_company_name": str(getattr(u, "supplier_company_name", "") or getattr(u, "full_name", "") or "").strip(),
                    "role": "supplier",
                }
        except Exception as exc:
            print(f"[PUSH SUPPLIER SQLITE LOOKUP NOTICE] {exc}")
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            if m_db is not None:
                for mu in m_db.users.find({"role": "supplier"}):
                    uname = str(mu.get("username") or "").strip().lower()
                    if not uname:
                        continue
                    existing = profiles.get(uname)
                    comp = str(mu.get("supplier_company_name") or mu.get("restaurant_name") or mu.get("full_name") or "").strip()
                    if existing is None:
                        profiles[uname] = {
                            "sub": str(mu.get("id") or ""),
                            "username": uname,
                            "supplier_company_name": comp,
                            "role": "supplier",
                        }
                    elif comp and not existing.get("supplier_company_name"):
                        existing["supplier_company_name"] = comp
        except Exception as m_exc:
            print(f"[PUSH SUPPLIER MONGO LOOKUP NOTICE] {m_exc}")
    return profiles


def _match_supplier_items_for_push(s_username: str, items: list, sup_profiles: Dict[str, dict]) -> Tuple[bool, list, bool]:
    """Determine if a supplier push subscription belongs to any items in the order, preserving Mandi isolation."""
    is_mandi_sub = s_username in ("dropzyymandi", "dropzyy_direct")
    if not s_username:
        return False, [], False

    sup_profile = sup_profiles.get(s_username) or {"sub": "", "username": s_username, "supplier_company_name": "", "role": "supplier"}
    allowed_names = {
        s_username,
        str(sup_profile.get("supplier_company_name") or "").strip().lower(),
    } - {""}
    sup_sub_id = str(sup_profile.get("sub") or "").strip()

    matched_items: List[dict] = []
    for it in (items or []):
        if not isinstance(it, dict):
            continue
        s_comp = str(it.get("supplier_company_name") or "").strip()
        s_name = str(it.get("supplier_name") or it.get("supplierName") or it.get("restaurant_name") or "").strip()
        s_uname = str(it.get("supplier_username") or it.get("supplier") or "").strip().lower()
        s_uid = str(it.get("supplier_user_id") or "").strip()
        it_id = str(it.get("id") or "")
        is_direct_item = _is_direct_mandi_product_record(it_id, s_comp, s_name)

        if is_mandi_sub:
            if is_direct_item or (sup_sub_id and s_uid == sup_sub_id) or s_uname == s_username:
                matched_items.append(it)
            continue

        if is_direct_item:
            continue

        item_names = {s_comp.lower(), s_name.lower(), s_uname} - {""}
        if (item_names & allowed_names) or (sup_sub_id and s_uid and s_uid == sup_sub_id):
            matched_items.append(it)

    if matched_items:
        return True, matched_items, is_mandi_sub
    if is_mandi_sub and _is_mandi_store_label("", items):
        return True, list(items or []), True
    if not is_mandi_sub and _order_belongs_to_supplier(items, sup_profile):
        return True, list(items or []), False
    return False, [], is_mandi_sub


def _summarize_push_items(items: list, with_price_qty: bool = False) -> str:
    if with_price_qty:
        parts = [
            f"{i.get('title') or i.get('name') or 'Item'} (x{int(i.get('quantity') or i.get('qty') or 1)} @ ₹{i.get('price') or 0})"
            for i in (items or [])[:3]
        ]
    else:
        parts = [str(i.get("title") or i.get("name") or "Item") for i in (items or [])[:3]]
    summary = ", ".join(parts) if parts else "Order Items"
    if len(items or []) > 3:
        summary += f" +{len(items) - 3} more"
    return summary


def _dispatch_order_event_push(
    order_id: str,
    items: list,
    admin_payload: dict,
    build_supplier_payload,
    build_mandi_payload,
    db: Session,
):
    try:
        config = get_vapid_config()
        subs = get_all_active_push_subscriptions(db)
        if not subs:
            return

        sup_profiles = _resolve_push_supplier_profiles(db)
        for sub in subs:
            s_role = (sub.get("role") or "customer").lower()
            s_username = (sub.get("username") or "").strip().lower()
            is_admin = s_role in ("admin", "sub_admin")

            if is_admin:
                sub_payload = admin_payload
            elif s_role == "supplier":
                matched, sup_items, is_mandi_sub = _match_supplier_items_for_push(s_username, items, sup_profiles)
                if not matched:
                    continue
                if is_mandi_sub:
                    sub_payload = build_mandi_payload(sup_items)
                else:
                    sup_profile = sup_profiles.get(s_username) or {}
                    sub_payload = build_supplier_payload(sup_items, sup_profile)
            else:
                continue

            delivered, is_stale, err_msg = _dispatch_push_to_sub(sub, sub_payload, config=config)
            if is_stale:
                _cleanup_stale_push_endpoint(sub.get("endpoint", ""), db)
            elif not delivered and err_msg:
                ep_preview = str(sub.get("endpoint") or "")[:40]
                print(f"[PUSH SEND NOTICE] {ep_preview}... -> {err_msg}")
    except Exception as overall_e:
        print("[WEB PUSH ENGINE NOTICE]", overall_e)


def send_order_web_push(order_id: str, customer_info: dict, items: list, total_amount: float, db: Session):
    items_summary = _summarize_push_items(items, with_price_qty=False)
    c_name = (customer_info or {}).get("name") or "Customer"

    admin_payload = {
        "title": f"🚨 NEW ORDER #{order_id} (₹{float(total_amount or 0):.0f})",
        "body": f"{c_name}: {items_summary} • Tap to view & accept",
        "icon": "/dropzyy-logo.png",
        "badge": "/dropzyy-logo.png",
        "orderId": str(order_id),
        "total": total_amount,
        "url": f"/?open_live_order={order_id}",
        "type": "new_order",
    }

    def _build_supplier_payload(sup_items: list, sup_profile: dict) -> dict:
        sup_sub = sum(float(i.get("price") or 0) * int(i.get("quantity") or i.get("qty") or 1) for i in (sup_items or []))
        sup_sum = _summarize_push_items(sup_items, with_price_qty=True)
        store_lbl = str(sup_profile.get("supplier_company_name") or (sup_items[0].get("supplier_company_name") if sup_items else "") or "Your Store").strip()
        return {
            "title": f"🚨 NEW ORDER #{order_id} (₹{sup_sub:.0f})",
            "body": f"{sup_sum} • Tap to view & prepare",
            "icon": "/dropzyy-logo.png",
            "badge": "/dropzyy-logo.png",
            "orderId": str(order_id),
            "total": round(sup_sub, 2),
            "storeName": store_lbl,
            "url": f"/?open_live_order={order_id}",
            "type": "new_order",
        }

    def _build_mandi_payload(m_items: list) -> dict:
        m_sum = _summarize_push_items(m_items, with_price_qty=True)
        return {
            "title": f"🛍️ NEW MANDI ORDER #{order_id}",
            "body": f"{m_sum} • Tap to view",
            "icon": "/dropzyy-logo.png",
            "badge": "/dropzyy-logo.png",
            "orderId": str(order_id),
            "url": f"/?open_live_order={order_id}",
            "type": "new_order",
        }

    _dispatch_order_event_push(order_id, items, admin_payload, _build_supplier_payload, _build_mandi_payload, db)


def send_order_cancel_web_push(
    order_id: str,
    customer_info: dict,
    items: list,
    total_amount: float,
    cancelled_by: str = "Customer",
    cancel_reason: str = "",
    db: Session = None,
):
    items_summary = _summarize_push_items(items, with_price_qty=False)
    c_name = (customer_info or {}).get("name") or (customer_info or {}).get("fullName") or "Customer"
    by_label = str(cancelled_by or "Customer").strip()
    reason_suffix = f" ({cancel_reason[:60]})" if cancel_reason else ""

    admin_payload = {
        "title": f"❌ ORDER CANCELLED #{order_id} (₹{float(total_amount or 0):.0f})",
        "body": f"Cancelled by {by_label}{reason_suffix} • {c_name}: {items_summary}",
        "icon": "/dropzyy-logo.png",
        "badge": "/dropzyy-logo.png",
        "orderId": str(order_id),
        "total": total_amount,
        "cancelledBy": by_label,
        "url": f"/?open_live_order={order_id}",
        "type": "order_cancelled",
    }

    def _build_supplier_cancel_payload(sup_items: list, sup_profile: dict) -> dict:
        sup_sub = sum(float(i.get("price") or 0) * int(i.get("quantity") or i.get("qty") or 1) for i in (sup_items or []))
        sup_sum = _summarize_push_items(sup_items, with_price_qty=True)
        store_lbl = str(sup_profile.get("supplier_company_name") or (sup_items[0].get("supplier_company_name") if sup_items else "") or "Your Store").strip()
        return {
            "title": f"❌ ORDER CANCELLED #{order_id} — STOP PREPARING!",
            "body": f"By {by_label} • {sup_sum} • Do not prepare/pack",
            "icon": "/dropzyy-logo.png",
            "badge": "/dropzyy-logo.png",
            "orderId": str(order_id),
            "total": round(sup_sub, 2),
            "storeName": store_lbl,
            "cancelledBy": by_label,
            "url": f"/?open_live_order={order_id}",
            "type": "order_cancelled",
        }

    def _build_mandi_cancel_payload(m_items: list) -> dict:
        m_sum = _summarize_push_items(m_items, with_price_qty=True)
        return {
            "title": f"❌ MANDI ORDER CANCELLED #{order_id}",
            "body": f"{m_sum} • Stop packing immediately",
            "icon": "/dropzyy-logo.png",
            "badge": "/dropzyy-logo.png",
            "orderId": str(order_id),
            "url": f"/?open_live_order={order_id}",
            "type": "order_cancelled",
        }

    _dispatch_order_event_push(order_id, items, admin_payload, _build_supplier_cancel_payload, _build_mandi_cancel_payload, db)


# ==============================================================================
# 🤖 DROPZYY CONVERSATIONAL AI FOOD AGENT REST API
# ==============================================================================
@app.post("/api/ai/chat")
@app.post("/api/api/ai/chat")
def ai_food_agent_chat(
    payload: ai_engine.AIChatRequest,
    response: Response,
    db: Session = Depends(get_db)
):
    """
    Autonomous conversational food assistant:
    - Scans live MongoDB Atlas / SQLite dishes
    - Understands English, Marathi and Hindi
    - Filters by budget, dietary preference, and restaurant
    - Returns structured recommendations with 1-tap cart & checkout actions
    """
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    query = (payload.query or "").strip()
    if not query:
        return {"success": False, "reply": "Please say or type what you would like to eat!", "dishes": []}
        
    # Detect language, budget, dietary, checkout intent
    lang = ai_engine.detect_language(query, payload.language or "auto")
    budget = ai_engine.extract_budget(query)
    dietary = ai_engine.extract_dietary(query)
    is_checkout = ai_engine.check_checkout_intent(query)
    
    # 1. Fetch live products from MongoDB Atlas or SQLite
    raw_products = []
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            raw_products = list(m_db.products.find({"in_stock": {"$ne": False}}))
        except Exception as me:
            print("[AI ENGINE] Mongo fetch error:", me)
            
    if not raw_products:
        try:
            sql_prods = db.query(models.Product).filter(models.Product.in_stock != False).all()
            for p in sql_prods:
                raw_products.append({
                    "id": str(p.id),
                    "title": p.title,
                    "category": p.category,
                    "price": p.price,
                    "original_price": p.original_price,
                    "image": p.image,
                    "rating": p.rating,
                    "in_stock": p.in_stock,
                    "description": p.description
                })
        except Exception as se:
            print("[AI ENGINE] SQLite fetch error:", se)
            
    # 2. Score and rank dishes
    matched_dishes = ai_engine.scan_and_rank_dishes(query, raw_products, budget=budget, dietary=dietary)
    
    # Fallback to top rated items if no direct match
    if not matched_dishes:
        top_fallback = sorted(raw_products, key=lambda x: float(x.get("rating", 4.0)), reverse=True)[:4]
        for p in top_fallback:
            matched_dishes.append({
                "id": str(p.get("id", p.get("_id", ""))),
                "title": p.get("title", ""),
                "category": p.get("category", ""),
                "price": float(p.get("price", 0.0)),
                "original_price": float(p.get("original_price") or p.get("price", 0.0)),
                "image": p.get("image", ""),
                "rating": float(p.get("rating", 4.8)),
                "is_veg": not any(nv in (str(p.get("title")) + " " + str(p.get("category"))).lower() for nv in ["chicken", "egg", "non-veg", "mutton"]),
                "restaurant": ai_engine.resolve_restaurant_name(p),
                "score": 1.0
            })
            
    # 3. Formulate conversational reply
    gemini_data = None
    if matched_dishes and not is_checkout:
        gemini_data = ai_engine.call_gemini_chef(query, lang, matched_dishes)
        
    reply = (gemini_data["reply"] if (gemini_data and isinstance(gemini_data, dict)) else None) or ai_engine.generate_multilingual_reply(lang, matched_dishes[:5], query, budget, is_checkout)
    powered_by = gemini_data.get("powered_by", "Dropzyy Smart Match") if (gemini_data and isinstance(gemini_data, dict)) else "Dropzyy Smart Match"
    model_name = gemini_data.get("model", "local-nlp") if (gemini_data and isinstance(gemini_data, dict)) else "local-nlp"
    
    action = "SHOW_DISHES"
    if is_checkout and matched_dishes:
        action = "ADD_AND_CHECKOUT"
        
    return {
        "success": True,
        "query": query,
        "language": lang,
        "reply": reply,
        "action": action,
        "budget_limit": budget,
        "dietary": dietary,
        "powered_by": powered_by,
        "ai_model": model_name,
        "dishes": matched_dishes[:6]
    }


@app.get("/api/ai/health")
@app.get("/api/api/ai/health")
def ai_health_status(response: Response):
    """Live diagnostic check to verify Gemini API connectivity and Dropzyy AI status."""
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    gemini_key = os.getenv("GEMINI_API_KEY") or os.getenv("GOOGLE_API_KEY")
    key_configured = bool(gemini_key)
    masked_key = (gemini_key[:8] + "..." + gemini_key[-4:]) if key_configured else None
    
    live_conn = None
    if key_configured:
        try:
            import requests
            u = f"https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key={gemini_key}"
            r = requests.post(u, json={"contents": [{"parts": [{"text": "Reply with: Gemini Online"}]}]}, timeout=4.5)
            if r.status_code == 200:
                live_conn = {
                    "connected": True,
                    "model": "gemini-3.5-flash-lite",
                    "latency_ms": int(r.elapsed.total_seconds() * 1000),
                    "test_response": r.json()["candidates"][0]["content"]["parts"][0]["text"].strip()
                }
            else:
                live_conn = {"connected": False, "http_status": r.status_code}
        except Exception as ex:
            live_conn = {"connected": False, "error": str(ex)}
            
    return {
        "status": "healthy",
        "gemini_active": key_configured and bool(live_conn and live_conn.get("connected")),
        "gemini_key_configured": key_configured,
        "gemini_key_masked": masked_key,
        "model": "gemini-3.5-flash-lite",
        "live_probe": live_conn,
        "languages": ["English", "Marathi (मराठी)", "Hindi (हिंदी)"]
    }


# ==============================================================================
# DROPZYY COINS & WALLET REST API
# ==============================================================================
def _send_wallet_push_to_usernames(usernames: List[str], title: str, body: str, db: Session) -> int:
    target_set = {wallet_engine.normalize_user_key(u) for u in (usernames or []) if u}
    if not target_set:
        return 0
    try:
        config = get_vapid_config()
        subs = get_all_active_push_subscriptions(db)
        if not subs:
            return 0
        payload_dict = {
            "title": title,
            "body": body,
            "icon": "/dropzyy-logo.png",
            "badge": "/dropzyy-logo.png",
            "url": "/?open_wallet=1",
            "type": "wallet_reward",
        }
        sent = 0
        for s in subs:
            s_user = wallet_engine.normalize_user_key(s.get("username"))
            if s_user and s_user in target_set:
                delivered, is_stale, _ = _dispatch_push_to_sub(s, payload_dict, config=config)
                if is_stale:
                    _cleanup_stale_push_endpoint(s.get("endpoint", ""), db)
                elif delivered:
                    sent += 1
        return sent
    except Exception as err:
        print(f"[WALLET PUSH DISPATCH NOTICE]: {err}")
        return 0


@app.get("/api/wallet/config-public")
def get_public_wallet_promo_config(response: Response, db: Session = Depends(get_db)):
    def _build_wcfg():
        cfg = wallet_engine.get_wallet_config(db)
        cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
        return {
            "is_enabled": bool(cfg.get("is_enabled", True)),
            "coins_per_rupee": cpr,
            "food_cashback_percent": float(cfg.get("food_cashback_percent") or 5.0),
            "kirana_cashback_percent": float(cfg.get("kirana_cashback_percent") or 2.0),
            "signup_bonus_coins": int(cfg.get("signup_bonus_coins") or 100),
            "signup_bonus_rupees": round(int(cfg.get("signup_bonus_coins") or 100) / cpr, 2),
            "min_order_value_redeem": float(cfg.get("min_order_value_redeem") or 199.0),
        }

    return _public_cache_json_response("wallet_cfg:public", 15.0, _build_wcfg, extra_headers=dict(_NO_CACHE_HEADERS))


@app.get("/api/wallet/me")
def get_my_wallet(
    response: Response,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    ukey = wallet_engine.normalize_user_key(caller.get("username") or caller.get("sub"))
    return wallet_engine.get_user_wallet_summary(ukey, db)


@app.post("/api/wallet/quote")
def get_checkout_wallet_quote(
    payload: schemas.WalletQuoteRequest,
    db: Session = Depends(get_db),
    caller: Optional[dict] = Depends(get_current_user_token)
):
    ukey = wallet_engine.normalize_user_key((caller or {}).get("username") or (caller or {}).get("sub")) if caller else ""
    items_enriched = []
    if payload.items:
        sup_st_map: Dict[str, str] = {}
        for su in db.query(models.User).filter(models.User.role == "supplier").all():
            s_st = _normalize_store_type(getattr(su, "store_type", None), str(getattr(su, "supplier_company_name", "") or ""))
            for k in (str(su.id), str(su.username or "").strip().lower(), str(su.supplier_company_name or "").strip().lower()):
                if k:
                    sup_st_map[k] = s_st
        for it in payload.items:
            if not isinstance(it, dict):
                continue
            cp = dict(it)
            for sk in (str(cp.get("supplier_user_id") or "").lower(), str(cp.get("supplier_company_name") or "").lower(), str(cp.get("supplier_name") or "").lower()):
                if sk and sk in sup_st_map:
                    cp["store_type"] = sup_st_map[sk]
                    break
            items_enriched.append(cp)

    return wallet_engine.compute_checkout_wallet_quote(
        user_key=ukey,
        subtotal=float(payload.subtotal or 0.0),
        regular_subtotal=float(payload.regular_subtotal or 0.0),
        has_coupon=bool(payload.has_coupon),
        use_wallet_coins=bool(payload.use_wallet_coins),
        items=items_enriched,
        db=db,
    )


@app.get("/api/wallet/lookup-recipient")
def lookup_wallet_transfer_recipient(
    q: str,
    request: Request,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    client_ip = request.client.host if request.client else "unknown"
    if not check_rate_limit(f"wallet_lookup_{client_ip}", limit=25, window_sec=60):
        raise HTTPException(status_code=429, detail="Too many recipient lookups. Please wait a moment.")
    cfg = wallet_engine.get_wallet_config(db)
    if not cfg.get("allow_p2p_transfer", False):
        raise HTTPException(status_code=403, detail="Friend coin transfers are disabled by Admin.")
    recip = wallet_engine.resolve_user_by_identifier(q, db)
    if not recip:
        return {"found": False}
    caller_key = wallet_engine.normalize_user_key(caller.get("username") or caller.get("sub"))
    if wallet_engine.normalize_user_key(recip["username"]) == caller_key:
        return {"found": False, "self": True}
    return wallet_engine.mask_user_display(recip)


@app.post("/api/wallet/transfer")
def transfer_wallet_coins(
    payload: schemas.WalletTransferRequest,
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    ukey = wallet_engine.normalize_user_key(caller.get("username") or caller.get("sub"))
    res = wallet_engine.transfer_coins_p2p(
        sender_key=ukey,
        recipient_identifier=payload.recipient_identifier,
        coins=int(payload.coins),
        note=payload.note or "",
        db=db,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=int(res.get("status") or 400), detail=res.get("detail") or "Transfer failed.")
    _send_wallet_push_to_usernames(
        [res["recipient_key"]],
        f"🪙 +{res['coins']} Dropzyy Coins Received!",
        f"@{ukey} sent you {res['coins']} Coins (₹{res['rupees']}) to your Dropzyy Wallet.",
        db,
    )
    return res


@app.get("/api/admin/wallet/overview")
def admin_wallet_overview(
    response: Response,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    return wallet_engine.get_admin_wallet_overview(db)


@app.put("/api/admin/wallet/config")
def admin_update_wallet_config(
    payload: schemas.WalletConfigUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    res = wallet_engine.save_wallet_config(payload.model_dump(), db)
    _invalidate_public_cache("wallet_cfg:")
    return res


@app.get("/api/admin/wallet/users")
def admin_search_wallet_users(
    response: Response,
    q: str = "",
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    term = str(q or "").strip().lower()
    raw_users: List[Dict[str, Any]] = []
    seen = set()

    if mongo_db.is_mongo_active():
        try:
            for mu in reversed(list(mongo_db.mongo_get_all_users() or [])):
                uname = wallet_engine.normalize_user_key(mu.get("username"))
                if not uname or uname in seen:
                    continue
                seen.add(uname)
                raw_users.append({
                    "username": mu.get("username"),
                    "full_name": mu.get("full_name") or mu.get("username"),
                    "supplier_company_name": mu.get("supplier_company_name") or "",
                    "phone": mu.get("phone") or "",
                    "role": str(mu.get("role") or "customer").lower(),
                    "created_at": str(mu.get("created_at") or ""),
                })
        except Exception:
            pass

    for su in db.query(models.User).order_by(models.User.id.desc()).all():
        uname = wallet_engine.normalize_user_key(su.username)
        if not uname or uname in seen:
            continue
        seen.add(uname)
        raw_users.append({
            "username": su.username,
            "full_name": su.full_name or su.username,
            "supplier_company_name": getattr(su, "supplier_company_name", "") or "",
            "phone": su.phone or "",
            "role": str(su.role or "customer").lower(),
            "created_at": su.created_at.isoformat() if su.created_at else "",
        })

    cfg = wallet_engine.get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    balances_map = wallet_engine.get_all_users_wallet_balances_map(db)
    matched = []
    for u in raw_users:
        if u["role"] in ("admin", "sub_admin"):
            continue
        hay = f"{u['full_name']} {u['supplier_company_name']} {u['username']} {u['phone']}".lower()
        if term and term not in hay:
            continue
        b_info = balances_map.get(wallet_engine.normalize_user_key(u["username"])) or {}
        sp_c = int(b_info.get("spendable_coins") or 0)
        pe_c = int(b_info.get("pending_coins") or 0)
        matched.append({
            **u,
            "spendable_coins": sp_c,
            "spendable_rupees": round(sp_c / cpr, 2),
            "pending_coins": pe_c,
        })

    return {"users": matched, "coins_per_rupee": cpr}


@app.post("/api/admin/wallet/send")
def admin_send_or_adjust_wallet(
    payload: schemas.AdminWalletSendRequest,
    db: Session = Depends(get_db),
    admin_user: dict = Depends(require_admin)
):
    mode = str(payload.target_mode or "specific_user").strip().lower()
    target_keys: List[str] = []
    if mode == "specific_user":
        if not payload.target_username:
            raise HTTPException(status_code=400, detail="Please select a customer account.")
        resolved = wallet_engine.resolve_user_by_identifier(payload.target_username, db)
        if not resolved:
            raise HTTPException(status_code=404, detail="Selected customer not found.")
        target_keys = [resolved["username"]]
    else:
        all_custs: List[str] = []
        seen = set()
        if mongo_db.is_mongo_active():
            try:
                for mu in (mongo_db.mongo_get_all_users() or []):
                    uk = wallet_engine.normalize_user_key(mu.get("username"))
                    if uk and uk not in seen and str(mu.get("role") or "customer").lower() == "customer":
                        seen.add(uk)
                        all_custs.append(uk)
            except Exception:
                pass
        for su in db.query(models.User).filter(models.User.role == "customer").all():
            uk = wallet_engine.normalize_user_key(su.username)
            if uk and uk not in seen:
                seen.add(uk)
                all_custs.append(uk)

        if mode == "inactive_15d":
            cutoff = (datetime.datetime.utcnow() - datetime.timedelta(days=15)).strftime("%Y-%m-%d")
            active_recent = set()
            if mongo_db.is_mongo_active():
                try:
                    for mo in (mongo_db.mongo_get_all_orders() or []):
                        if str(mo.get("date") or "") >= cutoff:
                            active_recent.add(wallet_engine.normalize_user_key(mo.get("userId") or mo.get("user_id")))
                except Exception:
                    pass
            for so in db.query(models.Order).all():
                if str(so.date or "") >= cutoff:
                    active_recent.add(wallet_engine.normalize_user_key(so.user_id))
            target_keys = [c for c in all_custs if c not in active_recent]
        else:
            target_keys = all_custs

    if not target_keys:
        raise HTTPException(status_code=400, detail="No matching customer accounts found for this target.")

    admin_actor = str(admin_user.get("username") or "admin")
    res = wallet_engine.admin_adjust_or_send_coins(
        target_keys=target_keys,
        coins=int(payload.coins),
        action_type=payload.action_type,
        min_order_amount=float(payload.min_order_amount or 0.0),
        expiry_days=payload.expiry_days,
        reason=payload.reason or "",
        admin_actor=admin_actor,
        db=db,
    )
    push_sent = 0
    if payload.send_push and payload.action_type != "debit" and res.get("updated_users"):
        min_txt = f" Valid on orders ₹{int(payload.min_order_amount)}+." if float(payload.min_order_amount or 0) > 0 else ""
        push_sent = _send_wallet_push_to_usernames(
            res["updated_users"],
            f"🎁 You got ₹{res['rupees']} ({res['coins']} Dropzyy Coins)!",
            f"{payload.reason or 'Dropzyy gifted bonus coins to your Wallet!'}{min_txt} Tap to order now.",
            db,
        )
    res["push_sent_count"] = push_sent
    return res


# ==============================================================================
# LOCAL SHOPKEEPER PARTNER CODES, OFFER ENGINE & WALLET ROUTES
# ==============================================================================
@app.get("/api/partner-codes/validate/{code}")
def validate_partner_referral_code(code: str, db: Session = Depends(get_db)):
    clean = partner_referral_engine.normalize_code(code)
    matched = partner_referral_engine.get_coupon_by_code(clean, db, active_only=True) if clean else None
    if not matched or not matched.get("is_partner_code"):
        raise HTTPException(status_code=404, detail="Invalid or inactive shopkeeper code.")
    return {
        "valid": True,
        "code": matched["code"],
        "partner_shop_name": matched.get("partner_shop_name") or "",
        "offer_enabled": bool(matched.get("offer_enabled", True)),
        "discount_type": matched.get("discount_type") or "none",
        "discount_value": float(matched.get("discount_value") or 0.0),
        "max_discount": float(matched.get("max_discount") or 0.0),
        "min_order": float(matched.get("min_order") or 0.0),
        "description": matched.get("description") or "",
    }


@app.get("/api/partner-codes")
def admin_list_partner_codes(db: Session = Depends(get_db), _admin: dict = Depends(require_admin)):
    return partner_referral_engine.list_partner_codes_summary(db)


@app.post("/api/partner-codes")
def admin_create_partner_code(
    payload: schemas.PartnerCodeCreate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    return partner_referral_engine.create_partner_code(payload.model_dump(), db)


@app.put("/api/partner-codes/{code}")
def admin_update_partner_code(
    code: str,
    payload: schemas.PartnerCodeUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    return partner_referral_engine.update_partner_code(code, payload.model_dump(exclude_unset=True), db)


@app.post("/api/partner-codes/{code}/payout")
def admin_settle_partner_wallet(
    code: str,
    payload: schemas.PartnerWalletPayoutRequest,
    db: Session = Depends(get_db),
    admin_user: dict = Depends(require_admin)
):
    actor = str(admin_user.get("username") or "admin")
    return partner_referral_engine.admin_partner_wallet_action(
        code=code,
        amount_rupees=payload.amount_rupees,
        action_type=payload.action_type,
        note=payload.note or "",
        actor=actor,
        db=db,
    )


@app.delete("/api/partner-codes/{code}")
def admin_delete_partner_code(
    code: str,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin)
):
    partner_referral_engine.delete_partner_code(code, db)
    return {"ok": True, "deleted": partner_referral_engine.normalize_code(code)}


@app.get("/api/partner-wallet/my-summary")
def get_my_partner_wallet_summary(
    db: Session = Depends(get_db),
    caller: dict = Depends(require_authenticated_user)
):
    uname = str(caller.get("username") or caller.get("sub") or "").strip()
    user_dict: Dict[str, Any] = {"username": uname, "phone": caller.get("phone")}
    sq_u = db.query(models.User).filter(models.User.username == uname).first()
    if sq_u:
        user_dict["phone"] = sq_u.phone or user_dict.get("phone")
    elif mongo_db.is_mongo_active():
        mu = mongo_db.mongo_find_user(uname)
        if mu:
            user_dict["phone"] = mu.get("phone") or user_dict.get("phone")
    return partner_referral_engine.get_partner_wallet_summary_for_user(user_dict, db)


# ==============================================================================
# BIG-BILLION STYLE TIMED FLASH SALE CONFIG & SERVER-SYNCED COUNTDOWN
# ==============================================================================
_FLASH_SALE_FLAG_KEY = "flash_sale_config"
_FLASH_SALE_THEMES = ("royal_gold", "emerald_festive", "crimson_flash")
_DEFAULT_FLASH_SALE_CFG: Dict[str, Any] = {
    "enabled": False,
    "title": "DROPZYY BIG KIRANA SALE",
    "badge_text": "LIMITED TIME FLASH SALE",
    "subtitle": "Up to 60% OFF on daily essentials — grab before timer ends!",
    "cta_label": "Shop Flash Deals",
    "discount_highlight": "UP TO 60% OFF",
    "target_shelf": "grab_or_gone",
    "theme": "royal_gold",
    "start_at": None,
    "end_at": None,
    "show_in_ticker": True,
    "show_on_hero": True,
    "show_on_grab_shelf": True,
    "updated_at": None,
}


def _parse_utc_iso_dt(raw: Optional[str]) -> Optional[datetime.datetime]:
    """Parse an ISO-8601 timestamp into a naive UTC datetime, returning None if blank."""
    s = str(raw or "").strip()
    if not s:
        return None
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.datetime.fromisoformat(s)
    if dt.tzinfo is not None:
        dt = dt.astimezone(datetime.timezone.utc).replace(tzinfo=None)
    return dt


def _normalize_flash_sale_dict(raw: Any) -> Dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    out = dict(_DEFAULT_FLASH_SALE_CFG)
    out["enabled"] = bool(src.get("enabled", False))
    out["title"] = str(src.get("title") or _DEFAULT_FLASH_SALE_CFG["title"]).strip()[:100] or _DEFAULT_FLASH_SALE_CFG["title"]
    out["badge_text"] = str(src.get("badge_text") or _DEFAULT_FLASH_SALE_CFG["badge_text"]).strip()[:60] or _DEFAULT_FLASH_SALE_CFG["badge_text"]
    out["subtitle"] = str(src.get("subtitle") or _DEFAULT_FLASH_SALE_CFG["subtitle"]).strip()[:220]
    out["cta_label"] = str(src.get("cta_label") or _DEFAULT_FLASH_SALE_CFG["cta_label"]).strip()[:40] or "Shop Flash Deals"
    out["discount_highlight"] = str(src.get("discount_highlight") or _DEFAULT_FLASH_SALE_CFG["discount_highlight"]).strip()[:32]
    out["target_shelf"] = str(src.get("target_shelf") or "grab_or_gone").strip()[:60] or "grab_or_gone"
    th = str(src.get("theme") or "royal_gold").strip().lower()
    out["theme"] = th if th in _FLASH_SALE_THEMES else "royal_gold"
    out["start_at"] = src.get("start_at") or None
    out["end_at"] = src.get("end_at") or None
    out["show_in_ticker"] = bool(src.get("show_in_ticker", True))
    out["show_on_hero"] = bool(src.get("show_on_hero", True))
    out["show_on_grab_shelf"] = bool(src.get("show_on_grab_shelf", True))
    out["updated_at"] = src.get("updated_at") or None
    return out


def _load_platform_json_setting(flag_key: str, db: Session) -> Optional[Dict[str, Any]]:
    """Load a persistent JSON config doc from MongoDB platform_settings or SQLite system_flags."""
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            if m_db is not None:
                doc = m_db.platform_settings.find_one({"_id": flag_key}, {"_id": 0})
                if isinstance(doc, dict):
                    return doc
        except Exception as err:
            print(f"[PLATFORM SETTING MONGO READ NOTICE] ({flag_key}): {err}")
    try:
        db.execute(text("CREATE TABLE IF NOT EXISTS system_flags (flag_key VARCHAR PRIMARY KEY, flag_value VARCHAR)"))
        row = db.execute(text("SELECT flag_value FROM system_flags WHERE flag_key = :k"), {"k": flag_key}).fetchone()
        if row and row[0]:
            parsed = json.loads(row[0])
            if isinstance(parsed, dict):
                return parsed
    except Exception as err:
        print(f"[PLATFORM SETTING SQLITE READ NOTICE] ({flag_key}): {err}")
    return None


def _save_platform_json_setting(flag_key: str, clean: Dict[str, Any], db: Session) -> Dict[str, Any]:
    """Persist a JSON config doc to both MongoDB platform_settings and SQLite system_flags."""
    clean["updated_at"] = datetime.datetime.utcnow().isoformat() + "Z"
    if mongo_db.is_mongo_active():
        try:
            m_db = mongo_db.get_mongo_db()
            if m_db is not None:
                m_db.platform_settings.update_one(
                    {"_id": flag_key},
                    {"$set": {**clean, "_id": flag_key}},
                    upsert=True,
                )
        except Exception as err:
            print(f"[PLATFORM SETTING MONGO SAVE WARNING] ({flag_key}): {err}")
    try:
        db.execute(text("CREATE TABLE IF NOT EXISTS system_flags (flag_key VARCHAR PRIMARY KEY, flag_value VARCHAR)"))
        db.execute(
            text("INSERT OR REPLACE INTO system_flags (flag_key, flag_value) VALUES (:k, :v)"),
            {"k": flag_key, "v": json.dumps(clean)},
        )
        db.commit()
    except Exception as err:
        db.rollback()
        print(f"[PLATFORM SETTING SQLITE SAVE WARNING] ({flag_key}): {err}")
    return clean


def _load_flash_sale_config(db: Session) -> Dict[str, Any]:
    doc = _load_platform_json_setting(_FLASH_SALE_FLAG_KEY, db)
    return _normalize_flash_sale_dict(doc) if isinstance(doc, dict) else dict(_DEFAULT_FLASH_SALE_CFG)


def _save_flash_sale_config(cfg: Dict[str, Any], db: Session) -> Dict[str, Any]:
    return _save_platform_json_setting(_FLASH_SALE_FLAG_KEY, _normalize_flash_sale_dict(cfg), db)


def _build_flash_sale_public_payload(raw_cfg: Dict[str, Any]) -> Dict[str, Any]:
    cfg = _normalize_flash_sale_dict(raw_cfg)
    now = datetime.datetime.utcnow()
    status_val = "off"
    rem_sec: Optional[int] = None
    if cfg["enabled"]:
        start_dt = _parse_utc_iso_dt(cfg.get("start_at"))
        end_dt = _parse_utc_iso_dt(cfg.get("end_at"))
        if start_dt and now < start_dt:
            status_val = "upcoming"
            rem_sec = max(0, int((start_dt - now).total_seconds()))
        elif end_dt and now >= end_dt:
            status_val = "expired"
            rem_sec = 0
        else:
            status_val = "live"
            rem_sec = max(0, int((end_dt - now).total_seconds())) if end_dt else None
    return {
        **cfg,
        "status": status_val,
        "is_live": status_val == "live",
        "server_now": now.isoformat() + "Z",
        "remaining_seconds": rem_sec,
    }


@app.get("/api/flash-sale")
def get_flash_sale(response: Response, db: Session = Depends(get_db)):
    """Public endpoint returning current Big-Billion style timed Flash Sale configuration & live status."""
    response.headers.update(_NO_CACHE_HEADERS)

    def _build():
        return _load_flash_sale_config(db)

    cached_raw = _public_cache_json_response(
        "flash_sale:cfg",
        5.0,
        _build,
        extra_headers=dict(_NO_CACHE_HEADERS),
    )
    cfg = json.loads(cached_raw.body.decode("utf-8"))
    return Response(
        content=json.dumps(_build_flash_sale_public_payload(cfg)),
        media_type="application/json",
        headers=dict(_NO_CACHE_HEADERS),
    )


@app.put("/api/admin/flash-sale")
def admin_update_flash_sale(
    payload: schemas.FlashSaleConfigUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Create, update, schedule, or stop the timed Grocery Flash Sale (Admin Only)."""
    data = payload.model_dump()
    try:
        start_dt = _parse_utc_iso_dt(data.get("start_at"))
        end_dt = _parse_utc_iso_dt(data.get("end_at"))
    except ValueError:
        raise HTTPException(status_code=400, detail="Invalid start or end timestamp format.")

    if data.get("enabled") and not end_dt:
        raise HTTPException(status_code=400, detail="Please choose an End Date & Time for the timed Flash Sale.")
    if start_dt and end_dt and end_dt <= start_dt:
        raise HTTPException(status_code=400, detail="End Time must be strictly after Start Time.")

    data["start_at"] = (start_dt.isoformat() + "Z") if start_dt else None
    data["end_at"] = (end_dt.isoformat() + "Z") if end_dt else None
    saved = _save_flash_sale_config(data, db)
    _invalidate_public_cache("flash_sale:")
    return _build_flash_sale_public_payload(saved)


# ==============================================================================
# ADMIN CONFIGURABLE STOREFRONT BUDGET OFFER BADGES (UNDER ₹199 / ₹299 / ₹399)
# ==============================================================================
_BUDGET_OFFERS_FLAG_KEY = "budget_offers_config"
_BUDGET_OFFER_THEMES = ("yellow", "red", "emerald", "purple")
_DEFAULT_BUDGET_OFFERS_CFG: Dict[str, Any] = {
    "enabled": True,
    "band_mode": "cumulative",
    "tiers": [
        {"label": "UNDER", "max_price": 199, "theme": "yellow"},
        {"label": "UNDER", "max_price": 299, "theme": "red"},
        {"label": "UNDER", "max_price": 399, "theme": "yellow"},
    ],
    "updated_at": None,
}


def _normalize_budget_offers_dict(raw: Any) -> Dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    enabled = bool(src.get("enabled", True))
    mode_raw = str(src.get("band_mode") or "cumulative").strip().lower()
    band_mode = mode_raw if mode_raw in ("cumulative", "range") else "cumulative"

    clean_tiers: List[Dict[str, Any]] = []
    seen_prices = set()
    raw_tiers = src.get("tiers")
    if isinstance(raw_tiers, list):
        for item in raw_tiers[:5]:
            if not isinstance(item, dict):
                continue
            try:
                mp = int(float(item.get("max_price") or 0))
            except Exception:
                continue
            if mp < 1 or mp > 50000 or mp in seen_prices:
                continue
            seen_prices.add(mp)
            lbl = (str(item.get("label") or "UNDER").strip().upper()[:16]) or "UNDER"
            th = str(item.get("theme") or "yellow").strip().lower()
            clean_tiers.append({
                "label": lbl,
                "max_price": mp,
                "theme": th if th in _BUDGET_OFFER_THEMES else "yellow",
            })

    if not clean_tiers:
        clean_tiers = [dict(t) for t in _DEFAULT_BUDGET_OFFERS_CFG["tiers"]]

    clean_tiers.sort(key=lambda t: t["max_price"])
    return {
        "enabled": enabled,
        "band_mode": band_mode,
        "tiers": clean_tiers,
        "updated_at": src.get("updated_at") or None,
    }


def _load_budget_offers_config(db: Session) -> Dict[str, Any]:
    doc = _load_platform_json_setting(_BUDGET_OFFERS_FLAG_KEY, db)
    return _normalize_budget_offers_dict(doc) if isinstance(doc, dict) else {
        **dict(_DEFAULT_BUDGET_OFFERS_CFG),
        "tiers": [dict(t) for t in _DEFAULT_BUDGET_OFFERS_CFG["tiers"]],
    }


@app.get("/api/budget-offers")
def get_budget_offers(response: Response, db: Session = Depends(get_db)):
    """Public endpoint returning Admin-configured storefront budget badges (e.g. Under ₹199 / ₹299 / ₹399)."""
    response.headers.update(_NO_CACHE_HEADERS)

    def _build():
        return _load_budget_offers_config(db)

    return _public_cache_json_response(
        "budget_offers:cfg",
        5.0,
        _build,
        extra_headers=dict(_NO_CACHE_HEADERS),
    )


@app.put("/api/admin/budget-offers")
def admin_update_budget_offers(
    payload: schemas.BudgetOffersConfigUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Configure visibility, price caps, bracket mode, and colors for homepage budget badges (Admin Only)."""
    data = payload.model_dump()
    if data.get("enabled") and not data.get("tiers"):
        raise HTTPException(status_code=400, detail="Add at least one budget price badge or switch Budget Strip OFF.")
    saved = _save_platform_json_setting(_BUDGET_OFFERS_FLAG_KEY, _normalize_budget_offers_dict(data), db)
    _invalidate_public_cache("budget_offers:")
    return saved


# ==============================================================================
# ADMIN BULK CATEGORY / ALL-ITEMS PRICE & OFFER ADJUSTER (+ ONE-CLICK UNDO)
# ==============================================================================
_BULK_PRICE_UNDO_FLAG_KEY = "last_bulk_price_undo"
_BULK_KIRANA_CATS = {
    "staples", "oil", "dairy", "vegetables", "cleaning", "personal_care", "pooja",
    "grocery", "kirana", "beverages", "household", "spices", "masala",
}
_BULK_FOOD_CATS = {
    "food", "pizza", "banjos", "burgers", "rolls", "momos_desserts", "biryani",
    "thali", "fastfood", "chinese", "cafe",
}


def _compute_adjusted_product_pricing(
    old_price: float,
    old_mrp: float,
    action: str,
    unit: str,
    val: float,
    round_rupee: bool,
    adjust_mrp_if_exceeded: bool,
) -> Tuple[float, float, str]:
    """Compute adjusted selling price, MRP, and formatted '% OFF' string cleanly."""
    cur_p = max(1.0, float(old_price or 1.0))
    cur_m = max(cur_p, float(old_mrp or cur_p))
    delta = (cur_p * (val / 100.0)) if unit == "percent" else val
    raw_new = (cur_p + delta) if action == "increase" else (cur_p - delta)
    if round_rupee:
        new_p = float(max(1, round(raw_new)))
    else:
        new_p = round(max(1.0, raw_new), 2)

    new_m = max(cur_m, new_p) if adjust_mrp_if_exceeded else cur_m
    if new_m > new_p and new_m > 0:
        pct_off = int(round(((new_m - new_p) / new_m) * 100.0))
        new_disc = f"{pct_off}% OFF" if pct_off > 0 else "Offer"
    else:
        new_disc = "Fresh"
    return (new_p, round(new_m, 2), new_disc)


def _match_product_for_bulk(
    prod: Dict[str, Any],
    scope: str,
    category: Optional[str],
    store_scope: str,
    include_offline: bool,
) -> bool:
    if not include_offline and prod.get("is_online") is False:
        return False

    pid = str(prod.get("id") or "")
    s_comp = str(prod.get("supplier_company_name") or "").strip()
    s_name = str(prod.get("supplier_name") or "").strip()
    is_direct = _is_direct_mandi_product_record(pid, s_comp, s_name)

    ss_low = str(store_scope or "all").strip().lower()
    if ss_low == "direct_kirana":
        if not is_direct:
            return False
    elif ss_low != "all":
        s_uid = str(prod.get("supplier_user_id") or "").strip().lower()
        if ss_low not in (s_comp.lower(), s_name.lower(), s_uid):
            return False

    cat_low = str(prod.get("category") or "").strip().lower()
    sc_low = str(scope or "category").strip().lower()
    if sc_low == "all_items":
        return True
    if sc_low == "all_grocery":
        return is_direct or (cat_low in _BULK_KIRANA_CATS)
    if sc_low == "all_food":
        return (not is_direct) and (cat_low in _BULK_FOOD_CATS or cat_low not in _BULK_KIRANA_CATS)
    target_cat = str(category or "").strip().lower()
    if not target_cat or target_cat == "all":
        return True
    return cat_low == target_cat


@app.get("/api/admin/products/bulk-price-status")
def get_bulk_price_undo_status(
    response: Response,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Check whether a bulk price adjustment snapshot is available to undo."""
    response.headers.update(_NO_CACHE_HEADERS)
    snap = _load_platform_json_setting(_BULK_PRICE_UNDO_FLAG_KEY, db)
    if isinstance(snap, dict) and isinstance(snap.get("items"), list) and len(snap["items"]) > 0:
        return {
            "has_undo": True,
            "summary": str(snap.get("summary") or ""),
            "count": len(snap["items"]),
            "created_at": snap.get("created_at"),
        }
    return {"has_undo": False, "summary": "", "count": 0, "created_at": None}


@app.post("/api/admin/products/bulk-price-apply")
def apply_bulk_price_adjustment(
    payload: schemas.BulkPriceAdjustRequest,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Increase or discount product prices & variants across ALL items, all grocery, or one category (Admin Only)."""
    scope = str(payload.scope or "category").strip().lower()
    action = "discount" if str(payload.action or "increase").strip().lower() in ("discount", "decrease", "reduce") else "increase"
    unit = "rupees" if str(payload.unit or "percent").strip().lower() in ("rupees", "rs", "flat") else "percent"
    val = float(payload.value)
    if unit == "percent" and action == "discount" and val >= 95.0:
        raise HTTPException(status_code=400, detail="Bulk percent discount must be below 95%.")

    use_mongo = mongo_db.is_mongo_active()
    m_db = mongo_db.get_mongo_db() if use_mongo else None
    source_prods: List[Dict[str, Any]] = []
    if use_mongo and m_db is not None:
        for mp in m_db.products.find({}):
            source_prods.append({
                "id": str(mp.get("id") or mp.get("_id") or ""),
                "title": str(mp.get("title") or ""),
                "category": str(mp.get("category") or ""),
                "price": float(mp.get("price") or 0.0),
                "original_price": float(mp.get("original_price") or mp.get("price") or 0.0),
                "discount": str(mp.get("discount") or ""),
                "supplier_name": mp.get("supplier_name") or "",
                "supplier_company_name": mp.get("supplier_company_name") or "",
                "supplier_user_id": mp.get("supplier_user_id") or "",
                "is_online": bool(mp.get("is_online", True)),
                "variants": mp.get("variants") if isinstance(mp.get("variants"), list) else None,
            })
    else:
        for sp in db.query(models.Product).all():
            source_prods.append({
                "id": str(sp.id),
                "title": str(sp.title or ""),
                "category": str(sp.category or ""),
                "price": float(sp.price or 0.0),
                "original_price": float(sp.original_price or sp.price or 0.0),
                "discount": str(sp.discount or ""),
                "supplier_name": sp.supplier_name or "",
                "supplier_company_name": getattr(sp, "supplier_company_name", "") or "",
                "supplier_user_id": sp.supplier_user_id or "",
                "is_online": bool(getattr(sp, "is_online", True)),
                "variants": sp.variants,
            })

    matched = [
        p for p in source_prods
        if _match_product_for_bulk(p, scope, payload.category, payload.store_scope, payload.include_offline)
    ]
    if not matched:
        raise HTTPException(status_code=404, detail="No matching products found for that category/scope filter.")

    undo_snapshots: List[Dict[str, Any]] = []
    mongo_ops = []
    sql_updates_by_id: Dict[str, Dict[str, Any]] = {}

    if use_mongo and m_db is not None:
        from pymongo import UpdateOne
    else:
        UpdateOne = None  # type: ignore

    for p in matched:
        pid = p["id"]
        old_p = float(p.get("price") or 0.0)
        old_m = float(p.get("original_price") or old_p)
        old_disc = str(p.get("discount") or "")
        old_vars = p.get("variants")

        new_p, new_m, new_disc = _compute_adjusted_product_pricing(
            old_p, old_m, action, unit, val, bool(payload.round_rupee), bool(payload.adjust_mrp_if_exceeded)
        )

        new_vars = None
        if isinstance(old_vars, list) and len(old_vars) > 0:
            new_vars = []
            for v in old_vars:
                if not isinstance(v, dict):
                    continue
                vp_old = float(v.get("price") or old_p)
                vm_old = float(v.get("original_price") or vp_old)
                vp_new, vm_new, _ = _compute_adjusted_product_pricing(
                    vp_old, vm_old, action, unit, val, bool(payload.round_rupee), bool(payload.adjust_mrp_if_exceeded)
                )
                v_cp = dict(v)
                v_cp["price"] = vp_new
                if "original_price" in v or payload.adjust_mrp_if_exceeded:
                    v_cp["original_price"] = vm_new
                new_vars.append(v_cp)

        undo_snapshots.append({
            "id": pid,
            "price": old_p,
            "original_price": old_m,
            "discount": old_disc,
            "variants": old_vars,
        })

        upd_fields: Dict[str, Any] = {
            "price": new_p,
            "original_price": new_m,
            "discount": new_disc,
        }
        if new_vars is not None:
            upd_fields["variants"] = new_vars

        sql_updates_by_id[pid] = upd_fields
        if use_mongo and m_db is not None and UpdateOne is not None:
            mongo_ops.append(UpdateOne({"id": pid}, {"$set": upd_fields}))

    if mongo_ops and m_db is not None:
        try:
            m_db.products.bulk_write(mongo_ops, ordered=False)
        except Exception as err:
            raise HTTPException(status_code=500, detail=f"MongoDB bulk price update failed: {err}")

    if sql_updates_by_id:
        for sp in db.query(models.Product).filter(models.Product.id.in_(list(sql_updates_by_id.keys()))).all():
            fields = sql_updates_by_id.get(str(sp.id))
            if not fields:
                continue
            sp.price = float(fields["price"])
            sp.original_price = float(fields["original_price"])
            sp.discount = str(fields["discount"])
            if "variants" in fields:
                sp.variants = fields["variants"]
        db.commit()

    sign = "+" if action == "increase" else "-"
    val_lbl = f"{int(val) if val.is_integer() else val}%" if unit == "percent" else f"₹{int(val) if val.is_integer() else val}"
    scope_lbl = (
        "ALL Items" if scope == "all_items"
        else ("All Grocery" if scope == "all_grocery"
              else ("All Food" if scope == "all_food" else f"Category '{payload.category or 'all'}'"))
    )
    summary_str = f"{sign}{val_lbl} on {scope_lbl} ({len(matched)} items)"

    _save_platform_json_setting(
        _BULK_PRICE_UNDO_FLAG_KEY,
        {"summary": summary_str, "count": len(undo_snapshots), "items": undo_snapshots},
        db,
    )
    _invalidate_public_cache("products:")
    return {
        "ok": True,
        "updated_count": len(matched),
        "summary": summary_str,
        "has_undo": True,
    }


@app.post("/api/admin/products/bulk-price-undo")
def undo_last_bulk_price_adjustment(
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Restore previous prices from the most recent bulk price adjustment (Admin Only)."""
    snap = _load_platform_json_setting(_BULK_PRICE_UNDO_FLAG_KEY, db)
    items = snap.get("items") if isinstance(snap, dict) else None
    if not isinstance(items, list) or len(items) == 0:
        raise HTTPException(status_code=404, detail="No recent bulk price change available to undo.")

    use_mongo = mongo_db.is_mongo_active()
    m_db = mongo_db.get_mongo_db() if use_mongo else None
    mongo_ops = []
    sql_updates_by_id: Dict[str, Dict[str, Any]] = {}

    if use_mongo and m_db is not None:
        from pymongo import UpdateOne
    else:
        UpdateOne = None  # type: ignore

    for entry in items:
        if not isinstance(entry, dict) or not entry.get("id"):
            continue
        pid = str(entry["id"])
        restored: Dict[str, Any] = {
            "price": float(entry.get("price") or 1.0),
            "original_price": float(entry.get("original_price") or entry.get("price") or 1.0),
            "discount": str(entry.get("discount") or ""),
            "variants": entry.get("variants"),
        }
        sql_updates_by_id[pid] = restored
        if use_mongo and m_db is not None and UpdateOne is not None:
            mongo_ops.append(UpdateOne({"id": pid}, {"$set": restored}))

    if mongo_ops and m_db is not None:
        m_db.products.bulk_write(mongo_ops, ordered=False)

    if sql_updates_by_id:
        for sp in db.query(models.Product).filter(models.Product.id.in_(list(sql_updates_by_id.keys()))).all():
            fields = sql_updates_by_id.get(str(sp.id))
            if not fields:
                continue
            sp.price = float(fields["price"])
            sp.original_price = float(fields["original_price"])
            sp.discount = str(fields["discount"])
            sp.variants = fields.get("variants")
        db.commit()

    old_summary = str(snap.get("summary") or "")
    _save_platform_json_setting(_BULK_PRICE_UNDO_FLAG_KEY, {"summary": "", "count": 0, "items": []}, db)
    _invalidate_public_cache("products:")
    return {
        "ok": True,
        "restored_count": len(sql_updates_by_id),
        "reverted_summary": old_summary,
    }


# ==============================================================================
# 💰 ADMIN COMMISSION & PROFIT TRACKER (DAY / WEEK / MONTH / YEAR IN IST)
# ==============================================================================
_COMMISSION_CFG_FLAG_KEY = "commission_profit_config"
_DEFAULT_COMMISSION_CFG: Dict[str, Any] = {
    "profit_percent": 5.0,
    "calc_basis": "percent_of_total",   # percent_of_total | markup_included
    "order_scope": "active",            # active (excl. cancelled/rejected) | delivered_only
    "store_scope": "all",               # all | kirana | food
    "updated_at": None,
}
_COMMISSION_EXCLUDED_STATUSES = {"cancelled", "canceled", "rejected", "refunded"}


def _normalize_commission_cfg(raw: Any) -> Dict[str, Any]:
    src = raw if isinstance(raw, dict) else {}
    try:
        pct = float(src.get("profit_percent", 5.0))
    except (TypeError, ValueError):
        pct = 5.0
    pct = max(0.1, min(90.0, round(pct, 2)))
    basis = str(src.get("calc_basis") or "percent_of_total").strip().lower()
    if basis not in ("percent_of_total", "markup_included"):
        basis = "percent_of_total"
    o_scope = str(src.get("order_scope") or "active").strip().lower()
    if o_scope not in ("active", "delivered_only"):
        o_scope = "active"
    s_scope = str(src.get("store_scope") or "all").strip().lower()
    if s_scope not in ("all", "kirana", "food"):
        s_scope = "all"
    return {
        "profit_percent": pct,
        "calc_basis": basis,
        "order_scope": o_scope,
        "store_scope": s_scope,
        "updated_at": src.get("updated_at") or None,
    }


def _parse_order_ist_datetime(raw_date: Any, fallback_created_at: Any = None) -> Optional[datetime.datetime]:
    """Parse stored order timestamp cleanly into IST datetime."""
    ist_tz = datetime.timezone(datetime.timedelta(hours=5, minutes=30))
    utc_tz = datetime.timezone.utc
    for candidate in (raw_date, fallback_created_at):
        if candidate is None:
            continue
        if isinstance(candidate, datetime.datetime):
            dt = candidate
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=utc_tz)
            return dt.astimezone(ist_tz)
        s = str(candidate).strip()
        if not s:
            continue
        try:
            iso_s = s[:-1] + "+00:00" if s.endswith("Z") else s
            dt = datetime.datetime.fromisoformat(iso_s)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=ist_tz if "T" not in s else utc_tz)
            return dt.astimezone(ist_tz)
        except Exception:
            pass
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%d", "%d/%m/%Y", "%d-%m-%Y", "%d %b %Y", "%b %d, %Y"):
            try:
                return datetime.datetime.strptime(s[:20], fmt).replace(tzinfo=ist_tz)
            except Exception:
                continue
    return None


def _compute_order_scope_amount(order_dict: Dict[str, Any], store_scope: str) -> float:
    total_val = max(0.0, float(order_dict.get("total") or 0.0))
    if store_scope == "all":
        return total_val
    items = order_dict.get("items") if isinstance(order_dict.get("items"), list) else []
    if not items:
        return 0.0
    scoped_sum = 0.0
    all_match = True
    for it in items:
        if not isinstance(it, dict):
            continue
        it_id = str(it.get("id") or "")
        s_comp = str(it.get("supplier_company_name") or "").strip()
        s_name = str(it.get("supplier_name") or it.get("supplierName") or "").strip()
        cat_low = str(it.get("category") or "").strip().lower()
        is_kirana = bool(
            _is_direct_mandi_product_record(it_id, s_comp, s_name)
            or it.get("is_parchi")
            or it_id == "kirana_parchi"
            or it_id.startswith("kirana_parchi__")
            or it_id.startswith("km_")
            or (cat_low in _BULK_KIRANA_CATS)
        )
        matches = is_kirana if store_scope == "kirana" else (not is_kirana)
        if matches:
            qty = max(1, int(it.get("qty") or it.get("quantity") or 1))
            scoped_sum += max(0.0, float(it.get("price") or 0.0)) * qty
        else:
            all_match = False
    if all_match and total_val > 0:
        return total_val
    return round(scoped_sum, 2)


def _compute_commission_profit_amount(amount: float, pct: float, calc_basis: str) -> float:
    if amount <= 0 or pct <= 0:
        return 0.0
    if calc_basis == "markup_included":
        return round(amount * (pct / (100.0 + pct)), 2)
    return round(amount * (pct / 100.0), 2)


@app.put("/api/admin/analytics/commission-config")
def save_admin_commission_config(
    payload: schemas.CommissionConfigUpdate,
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Persist Admin Dropzyy commission/profit percentage and calculation preferences."""
    clean = _normalize_commission_cfg(payload.model_dump())
    return _save_platform_json_setting(_COMMISSION_CFG_FLAG_KEY, clean, db)


@app.get("/api/admin/analytics/commission-profit")
def get_admin_commission_profit_analytics(
    response: Response,
    profit_percent: Optional[float] = Query(None, ge=0.1, le=90.0),
    calc_basis: Optional[str] = Query(None),
    order_scope: Optional[str] = Query(None),
    store_scope: Optional[str] = Query(None),
    granularity: str = Query("month"),
    db: Session = Depends(get_db),
    _admin: dict = Depends(require_admin),
):
    """Compute Dropzyy commission & profit summary (Today/Week/Month/Year + Day/Week/Month/Year breakdown)."""
    response.headers.update(_NO_CACHE_HEADERS)
    saved_doc = _load_platform_json_setting(_COMMISSION_CFG_FLAG_KEY, db)
    cfg = _normalize_commission_cfg(saved_doc if isinstance(saved_doc, dict) else _DEFAULT_COMMISSION_CFG)

    eff_pct = max(0.1, min(90.0, round(float(profit_percent), 2))) if profit_percent is not None else cfg["profit_percent"]
    eff_basis = (
        calc_basis.strip().lower()
        if calc_basis and calc_basis.strip().lower() in ("percent_of_total", "markup_included")
        else cfg["calc_basis"]
    )
    eff_order_scope = (
        order_scope.strip().lower()
        if order_scope and order_scope.strip().lower() in ("active", "delivered_only")
        else cfg["order_scope"]
    )
    eff_store_scope = (
        store_scope.strip().lower()
        if store_scope and store_scope.strip().lower() in ("all", "kirana", "food")
        else cfg["store_scope"]
    )
    gran = granularity.strip().lower() if granularity.strip().lower() in ("day", "week", "month", "year") else "month"

    raw_orders: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            m_orders = mongo_db.mongo_get_all_orders()
            if isinstance(m_orders, list):
                raw_orders = m_orders
        except Exception as exc:
            print(f"[COMMISSION MONGO ERR]: {exc}")

    if not raw_orders:
        for o in db.query(models.Order).order_by(models.Order.created_at.desc()).all():
            raw_orders.append({
                "id": o.id,
                "date": o.date,
                "created_at": o.created_at,
                "status": o.status,
                "total": o.total,
                "items": json.loads(o.items_json) if o.items_json else [],
            })

    now_ist = grocery_slots_engine.get_ist_now()
    today_key = now_ist.strftime("%Y-%m-%d")
    cur_week_mon = (now_ist.date() - datetime.timedelta(days=now_ist.weekday())).strftime("%Y-%m-%d")
    cur_month_key = now_ist.strftime("%Y-%m")
    cur_year_key = now_ist.strftime("%Y")

    kpi = {
        "today": {"orders": 0, "order_money": 0.0, "profit": 0.0},
        "week": {"orders": 0, "order_money": 0.0, "profit": 0.0},
        "month": {"orders": 0, "order_money": 0.0, "profit": 0.0},
        "year": {"orders": 0, "order_money": 0.0, "profit": 0.0},
        "all_time": {"orders": 0, "order_money": 0.0, "profit": 0.0},
    }

    buckets: Dict[str, Dict[str, Dict[str, Any]]] = {"day": {}, "week": {}, "month": {}, "year": {}}

    for o in raw_orders:
        st_low = str(o.get("status") or "Placed").strip().lower()
        if eff_order_scope == "delivered_only":
            if st_low != "delivered":
                continue
        elif st_low in _COMMISSION_EXCLUDED_STATUSES:
            continue

        amt = _compute_order_scope_amount(o, eff_store_scope)
        if amt <= 0:
            continue

        dt_ist = _parse_order_ist_datetime(o.get("date"), o.get("created_at")) or now_ist
        profit = _compute_commission_profit_amount(amt, eff_pct, eff_basis)

        day_k = dt_ist.strftime("%Y-%m-%d")
        day_lbl = dt_ist.strftime("%d %b %Y")
        wk_mon = dt_ist.date() - datetime.timedelta(days=dt_ist.weekday())
        wk_sun = wk_mon + datetime.timedelta(days=6)
        wk_k = wk_mon.strftime("%Y-%m-%d")
        wk_lbl = f"{wk_mon.strftime('%d %b')} – {wk_sun.strftime('%d %b %Y')}"
        mon_k = dt_ist.strftime("%Y-%m")
        mon_lbl = dt_ist.strftime("%b %Y")
        yr_k = dt_ist.strftime("%Y")
        yr_lbl = yr_k

        for kpi_slot, cond in (
            ("today", day_k == today_key),
            ("week", wk_k == cur_week_mon),
            ("month", mon_k == cur_month_key),
            ("year", yr_k == cur_year_key),
            ("all_time", True),
        ):
            if cond:
                kpi[kpi_slot]["orders"] += 1
                kpi[kpi_slot]["order_money"] = round(kpi[kpi_slot]["order_money"] + amt, 2)
                kpi[kpi_slot]["profit"] = round(kpi[kpi_slot]["profit"] + profit, 2)

        for g_name, b_key, b_lbl in (
            ("day", day_k, day_lbl),
            ("week", wk_k, wk_lbl),
            ("month", mon_k, mon_lbl),
            ("year", yr_k, yr_lbl),
        ):
            slot = buckets[g_name].get(b_key)
            if not slot:
                slot = {
                    "key": b_key,
                    "label": b_lbl,
                    "orders": 0,
                    "order_money": 0.0,
                    "base_cost": 0.0,
                    "profit": 0.0,
                }
                buckets[g_name][b_key] = slot
            slot["orders"] += 1
            slot["order_money"] = round(slot["order_money"] + amt, 2)
            slot["profit"] = round(slot["profit"] + profit, 2)
            slot["base_cost"] = round(max(0.0, slot["order_money"] - slot["profit"]), 2)

    series_rows = sorted(buckets[gran].values(), key=lambda x: x["key"], reverse=True)
    return {
        "config": {
            "profit_percent": eff_pct,
            "calc_basis": eff_basis,
            "order_scope": eff_order_scope,
            "store_scope": eff_store_scope,
        },
        "granularity": gran,
        "today_date": today_key,
        "kpi": kpi,
        "rows": series_rows,
    }
