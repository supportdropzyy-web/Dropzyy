"""
Dropzyy 1 - MongoDB Database Configuration & Helper Functions
Supports MongoDB Atlas (Cloud) and Local MongoDB instances.
"""
import os
import re
import datetime
import time
import threading
from typing import Optional, List, Dict, Any
from pymongo import MongoClient
from pymongo.errors import ConnectionFailure, ServerSelectionTimeoutError
from dotenv import load_dotenv

load_dotenv()

# Read URI from environment variables (.env file)
MONGODB_URI = os.getenv("MONGODB_URI", "").strip()
DIRECT_MONGODB_URI = os.getenv("DIRECT_MONGODB_URI", "").strip()

if MONGODB_URI and "tlsAllowInvalidCertificates" not in MONGODB_URI:
    MONGODB_URI += "&tlsAllowInvalidCertificates=true" if "?" in MONGODB_URI else "?tlsAllowInvalidCertificates=true"

MONGODB_DB_NAME = os.getenv("MONGODB_DB_NAME", "dropzyy").strip()

_mongo_client: Optional[MongoClient] = None
_mongo_client_lock = threading.Lock()
_last_mongo_ping_ok: float = 0.0
_MONGO_PING_TTL_SEC: float = 30.0

def get_mongo_client() -> Optional[MongoClient]:
    """Return shared persistent MongoClient without pinging Atlas on every API call."""
    global _mongo_client, _last_mongo_ping_ok
    now = time.monotonic()
    client_ref = _mongo_client
    if client_ref is not None and (now - _last_mongo_ping_ok) < _MONGO_PING_TTL_SEC:
        return client_ref

    with _mongo_client_lock:
        now = time.monotonic()
        if _mongo_client is not None:
            if (now - _last_mongo_ping_ok) < _MONGO_PING_TTL_SEC:
                return _mongo_client
            try:
                _mongo_client.admin.command('ping')
                _last_mongo_ping_ok = time.monotonic()
                return _mongo_client
            except Exception:
                _mongo_client = None
                _last_mongo_ping_ok = 0.0

        try:
            import certifi
            ca_file = certifi.where()
        except Exception:
            ca_file = None

        pool_opts = {
            "serverSelectionTimeoutMS": 10000,
            "connectTimeoutMS": 10000,
            "socketTimeoutMS": 15000,
            "maxPoolSize": 50,
            "minPoolSize": 2,
        }
        attempts = [
            {"uri": MONGODB_URI, "kwargs": {**pool_opts, "tlsAllowInvalidCertificates": True}},
            {"uri": MONGODB_URI, "kwargs": {**pool_opts, "tls": True, "tlsAllowInvalidCertificates": True}},
            {"uri": MONGODB_URI, "kwargs": {**pool_opts}},
        ]
        if DIRECT_MONGODB_URI:
            attempts.insert(2, {"uri": DIRECT_MONGODB_URI, "kwargs": {**pool_opts, "tlsAllowInvalidCertificates": True}})
        if ca_file and MONGODB_URI:
            attempts.insert(0, {"uri": MONGODB_URI, "kwargs": {**pool_opts, "tlsCAFile": ca_file}})

        for att in attempts:
            if not att["uri"]:
                continue
            try:
                c = MongoClient(att["uri"], **att["kwargs"])
                c.admin.command('ping')
                _mongo_client = c
                _last_mongo_ping_ok = time.monotonic()
                print(f"[MONGODB SUCCESS] Connected to MongoDB Atlas Cloud Database: {MONGODB_DB_NAME}")
                return _mongo_client
            except Exception as err:
                print(f"[MONGODB CONNECTION NOTICE]: {err}")

        print("[MONGODB WARNING] Could not connect to MongoDB Atlas. Falling back to SQLite/Memory.")
        _mongo_client = None
        _last_mongo_ping_ok = 0.0
        return None

def get_mongo_db():
    client = get_mongo_client()
    if client is not None:
        return client[MONGODB_DB_NAME]
    return None

def is_mongo_active() -> bool:
    return get_mongo_db() is not None

# ==============================================================================
# MONGODB CRUD HELPER FUNCTIONS
# ==============================================================================

# 1. USER ACCOUNTS
def mongo_find_user_strict(identifier: str) -> Optional[Dict[str, Any]]:
    """Strictly find user by exact username or email (never by full_name) for authentication and session resolution."""
    db = get_mongo_db()
    if db is None or not identifier:
        return None
    import re
    clean = str(identifier).strip()
    clean_lower = clean.lower()
    user = db.users.find_one({
        "$or": [
            {"username": clean},
            {"username": clean_lower},
            {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
            {"email": clean_lower},
            {"email": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
        ]
    })
    if user and "_id" in user:
        user["_id"] = str(user["_id"])
    return user


def mongo_find_user(identifier: str) -> Optional[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None or not identifier: return None
    import re
    clean = str(identifier).strip()
    clean_lower = clean.lower()
    user = db.users.find_one({
        "$or": [
            {"username": clean},
            {"username": clean_lower},
            {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
            {"email": clean_lower},
            {"supplier_company_name": clean},
            {"supplier_company_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
            {"full_name": clean},
            {"full_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}}
        ]
    })
    if user and "_id" in user:
        user["_id"] = str(user["_id"])
    return user

def mongo_create_user(user_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return user_dict
    if "created_at" not in user_dict:
        user_dict["created_at"] = datetime.datetime.utcnow().isoformat()
    res = db.users.insert_one(user_dict)
    user_dict["_id"] = str(res.inserted_id)
    return user_dict

def mongo_get_all_users() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    users = list(db.users.find({}, {"password_hash": 0}))
    for u in users:
        u["_id"] = str(u["_id"])
    return users

def mongo_update_user_address(username: str, address_data: dict) -> bool:
    db = get_mongo_db()
    if db is None or not username: return False
    import re
    clean = str(username).strip().lower()
    res = db.users.update_many(
        {"$or": [
            {"username": clean}, 
            {"email": clean},
            {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}}
        ]},
        {"$set": {
            "full_name": address_data.get("full_name"),
            "phone": address_data.get("phone"),
            "street_address": address_data.get("street_address"),
            "city": address_data.get("city"),
            "pincode": address_data.get("pincode"),
            "address": address_data
        }}
    )
    return res.modified_count > 0

def mongo_delete_user(username: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    res = db.users.delete_one({"username": username.strip().lower()})
    return res.deleted_count > 0

def mongo_update_user_timings(identifier: str, open_time: str, close_time: str, store_open: bool, city: str = None, region: str = None) -> bool:
    db = get_mongo_db()
    if db is None: return False
    import re
    clean = str(identifier).strip()
    clean_lower = clean.lower()
    regex = re.compile(f"^{re.escape(clean)}$", re.IGNORECASE)

    update_data = {
        "open_time": open_time,
        "close_time": close_time,
        "store_open": bool(store_open)
    }
    if city:
        update_data["city"] = city.strip()
    if region:
        update_data["region"] = region.strip()

    res = db.users.update_many(
        {"$or": [
            {"username": regex},
            {"username": clean_lower},
            {"username": clean},
            {"email": regex},
            {"supplier_company_name": regex},
            {"restaurant_name": regex}
        ]},
        {"$set": update_data}
    )
    try:
        db.suppliers.update_many(
            {"$or": [
                {"name": regex},
                {"name_lower": clean_lower}
            ]},
            {"$set": update_data}
        )
    except Exception:
        pass
    return res.modified_count > 0

def mongo_update_user(identifier: str, update_dict: dict) -> bool:
    """Update fields on a user/supplier document in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None or not identifier or not update_dict: return False
    import re
    clean = str(identifier).strip()
    clean_lower = clean.lower()
    try:
        res = db.users.update_many(
            {"$or": [
                {"username": clean},
                {"username": clean_lower},
                {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
                {"email": clean_lower},
                {"supplier_company_name": clean},
                {"supplier_company_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
                {"full_name": clean},
                {"full_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}}
            ]},
            {"$set": update_dict}
        )
        print(f"[MONGODB USER UPDATE] Updated {res.modified_count} user docs matching '{identifier}': {list(update_dict.keys())}")
        return res.modified_count > 0
    except Exception as e:
        print(f"[MONGODB USER UPDATE ERR]: {e}")
        return False

# ==========================================
# Supplier Device Management (MongoDB Atlas)
# ==========================================
def mongo_get_user_devices(identifier: str) -> List[Dict[str, Any]]:
    """Get active device sessions directly from MongoDB Atlas dedicated collection."""
    db = get_mongo_db()
    if db is None or not identifier: return []
    clean = str(identifier).strip().lower()
    try:
        sessions = list(db.device_sessions.find({"username": clean, "is_active": True}, {"_id": 0}))
        if sessions:
            return sessions
        user = db.users.find_one({"$or": [{"username": clean}, {"email": clean}, {"supplier_company_name": str(identifier).strip()}]})
        if user and "active_devices" in user and isinstance(user["active_devices"], list):
            return user["active_devices"]
    except Exception as e:
        print(f"[MONGODB GET DEVICES ERR]: {e}")
    return []

def mongo_add_or_update_user_device(identifier: str, device_data: dict, max_devices: int = 1) -> tuple:
    """
    Directly register or refresh a device session in MongoDB Atlas for a supplier.
    Enforces max_devices limit. Returns (success: bool, message: str).
    """
    db = get_mongo_db()
    if db is None or not identifier or not device_data:
        return True, "MongoDB offline"
    clean = str(identifier).strip().lower()
    dev_id = str(device_data.get("device_id", "")).strip()
    if not dev_id:
        return True, "No device id supplied"

    try:
        user = db.users.find_one({"$or": [
            {"username": clean},
            {"email": clean},
            {"supplier_company_name": str(identifier).strip()}
        ]})
        user_max = int((user.get("max_devices") if user else None) or max_devices or 1)
        now_str = datetime.datetime.utcnow().isoformat()

        # Check existing active session for this device
        existing_sess = db.device_sessions.find_one({
            "username": clean,
            "device_id": dev_id,
            "is_active": True
        })

        if existing_sess:
            db.device_sessions.update_one(
                {"_id": existing_sess["_id"]},
                {"$set": {
                    "last_active_at": now_str,
                    "ip_address": device_data.get("ip_address") or existing_sess.get("ip_address"),
                    "device_name": device_data.get("device_name") or existing_sess.get("device_name")
                }}
            )
            return True, "Session refreshed"

        active_count = db.device_sessions.count_documents({
            "username": clean,
            "is_active": True
        })

        if active_count >= user_max:
            return False, f"Device limit exceeded! Your supplier account is restricted to {user_max} active device(s). It is currently logged in on {active_count} other device(s). Please log out from another device or ask Dropzyy Admin to increase your device limit."

        new_sess_doc = {
            "username": clean,
            "device_id": dev_id,
            "device_name": device_data.get("device_name") or "Web Browser",
            "ip_address": device_data.get("ip_address") or "",
            "user_agent": device_data.get("user_agent") or "",
            "is_active": True,
            "created_at": now_str,
            "last_active_at": now_str
        }
        db.device_sessions.update_one(
            {"username": clean, "device_id": dev_id},
            {"$set": new_sess_doc},
            upsert=True
        )

        active_list = list(db.device_sessions.find({"username": clean, "is_active": True}, {"_id": 0}))
        db.users.update_many({"$or": [{"username": clean}, {"email": clean}]}, {"$set": {"active_devices": active_list}})
        return True, "Device registered"
    except Exception as e:
        print(f"[MONGODB DEVICE REGISTER ERR]: {e}")
        return True, str(e)

def mongo_remove_user_device(identifier: str, device_id: str) -> bool:
    """Remove/inactivate a device session in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None or not identifier or not device_id: return False
    clean = str(identifier).strip().lower()
    try:
        db.device_sessions.update_many(
            {"username": clean, "device_id": str(device_id).strip()},
            {"$set": {"is_active": False}}
        )
        active_list = list(db.device_sessions.find({"username": clean, "is_active": True}, {"_id": 0}))
        db.users.update_many({"$or": [{"username": clean}, {"email": clean}]}, {"$set": {"active_devices": active_list}})
        return True
    except Exception as e:
        print(f"[MONGODB REMOVE DEVICE ERR]: {e}")
        return False

def mongo_reset_user_devices(identifier: str) -> bool:
    """Clear all active device sessions in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None or not identifier: return False
    clean = str(identifier).strip().lower()
    try:
        db.device_sessions.update_many(
            {"username": clean},
            {"$set": {"is_active": False}}
        )
        db.users.update_many({"$or": [{"username": clean}, {"email": clean}]}, {"$set": {"active_devices": []}})
        return True
    except Exception as e:
        print(f"[MONGODB RESET DEVICES ERR]: {e}")
        return False

def mongo_set_user_device_limit(identifier: str, max_devices: int) -> bool:
    """Update maximum allowed devices limit directly in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None or not identifier: return False
    clean = str(identifier).strip().lower()
    try:
        res = db.users.update_many(
            {"$or": [{"username": clean}, {"email": clean}, {"supplier_company_name": str(identifier).strip()}]},
            {"$set": {"max_devices": int(max_devices)}}
        )
        return res.modified_count > 0
    except Exception as e:
        print(f"[MONGODB SET DEVICE LIMIT ERR]: {e}")
        return False

def mongo_update_product_stock(product_id: str, stock_data: dict) -> bool:
    """Directly update product stock status, quantity and visibility in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None or not product_id: return False
    clean_id = str(product_id).strip()
    clauses = [{"id": clean_id}, {"title": clean_id}]
    if clean_id.isdigit():
        clauses.append({"id": int(clean_id)})
    try:
        from bson import ObjectId
        if ObjectId.is_valid(clean_id):
            clauses.append({"_id": ObjectId(clean_id)})
    except Exception:
        pass

    updates = {}
    if "in_stock" in stock_data:
        updates["in_stock"] = bool(stock_data["in_stock"])
    if "stock_quantity" in stock_data:
        try:
            updates["stock_quantity"] = max(0, int(stock_data["stock_quantity"]))
        except (ValueError, TypeError):
            pass
    if "show_stock_to_customer" in stock_data:
        updates["show_stock_to_customer"] = bool(stock_data["show_stock_to_customer"])
    if "is_online" in stock_data:
        updates["is_online"] = bool(stock_data["is_online"])
    if "grocery_shelf" in stock_data:
        rs = str(stock_data.get("grocery_shelf") or "").strip().lower()
        updates["grocery_shelf"] = rs if rs in ("top_picks", "grab_or_gone", "both") else ""
    if "shelf_priority" in stock_data:
        try:
            updates["shelf_priority"] = max(1, min(9999, int(stock_data["shelf_priority"])))
        except (ValueError, TypeError):
            pass
    if "mfg_date" in stock_data:
        updates["mfg_date"] = str(stock_data.get("mfg_date") or "").strip()[:40]
    if "expiry_date" in stock_data:
        updates["expiry_date"] = str(stock_data.get("expiry_date") or "").strip()[:40]

    if not updates:
        return False

    try:
        res = db.products.update_many({"$or": clauses}, {"$set": updates})
        return res.matched_count > 0 or res.modified_count > 0
    except Exception as e:
        print(f"[MONGODB UPDATE STOCK ERR]: {e}")
        return False

def mongo_get_all_restaurants() -> List[Dict[str, Any]]:
    """Retrieve all supplier partner restaurants and stores directly from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return []
    try:
        users = list(db.users.find({"role": "supplier"}, {"password": 0, "password_hash": 0}))
        # Preload latest uploaded store image IDs in one projected batch query (avoids N+1 queries & heavy blobs)
        missing_unames = []
        seen_batch = set()
        for u in users:
            uname_b = str(u.get("username") or "").strip()
            comp_b = str(u.get("supplier_company_name") or "").strip()
            key_b = (comp_b or uname_b).lower()
            b_img_b = str(u.get("banner_image") or u.get("cover_image") or "").strip()
            if key_b and not b_img_b and "banjo" not in key_b and "dropzyy1" not in key_b and uname_b and uname_b not in seen_batch:
                seen_batch.add(uname_b)
                missing_unames.append(uname_b)

        latest_img_by_user: Dict[str, str] = {}
        if missing_unames:
            try:
                img_cursor = db.images.find(
                    {"uploaded_by": {"$in": missing_unames}},
                    {"_id": 1, "id": 1, "uploaded_by": 1},
                ).sort("_id", -1)
                for img_doc in img_cursor:
                    up = str(img_doc.get("uploaded_by") or "").strip()
                    img_id = img_doc.get("id")
                    if up and up not in latest_img_by_user and img_id:
                        latest_img_by_user[up] = f"/api/images/{img_id}"
            except Exception:
                pass

        restaurants = []
        seen = set()
        for idx, u in enumerate(users):
            uname = str(u.get("username") or "").strip()
            comp = str(u.get("supplier_company_name") or "").strip()
            key = (comp or uname).lower()
            if not key or key in seen:
                continue
            if any(d in key or d in uname.lower() for d in ['sup_dev', 'fresh_sup', 'mongo_sup', 'test devices', 'fresh farm', 'mongo store', 'ramesh', 'supplier', 'amul', 'maharashtra farmers', 'dropzyymandi', 'dropzyy direct', 'dropzyy mandi']):
                continue
            seen.add(key)

            uid = u.get("id") or str(u.get("_id"))
            b_img = str(u.get("banner_image") or u.get("cover_image") or "").strip()
            m_img = str(u.get("menu_card_image") or "").strip()

            # Smart fallback to latest uploaded store images in MongoDB if not explicitly linked
            if not b_img:
                if "banjo" in key:
                    b_img = "/api/images/img_2fb9075497_1792486975.png"
                elif "dropzyy1" in key:
                    b_img = "/api/images/img_d0a319147b_1792861712.jpg"
                elif uname in latest_img_by_user:
                    b_img = latest_img_by_user[uname]

            if not m_img and "banjo" in key:
                m_img = "uploads/banjos_menu_card_page_1.jpg"

            raw_reg = str(u.get("region") or "").strip()
            clean_reg = "Jalgaon" if raw_reg.lower() == "savda" else raw_reg
            restaurants.append({
                "id": uid,
                "username": uname,
                "full_name": u.get("full_name") or comp or uname,
                "supplier_company_name": comp or uname,
                "role": "supplier",
                "store_type": (
                    str(u.get("store_type") or "").strip().lower()
                    if str(u.get("store_type") or "").strip().lower() in ("restaurant", "kirana", "both")
                    else ("kirana" if any(k in (comp or uname).lower() for k in ("kirana", "grocery", "mart", "supermarket", "provision")) else "restaurant")
                ),
                "city": u.get("city") or (u.get("address") or {}).get("city") or "Savda",
                "region": clean_reg,
                "open_time": u.get("open_time") or "08:00 AM",
                "close_time": u.get("close_time") or "10:00 PM",
                "store_open": False if u.get("store_open") in [False, 0, "false", "0", "False"] else bool(u.get("store_open", True)),
                "banner_image": b_img,
                "menu_card_image": m_img
            })
        return restaurants
    except Exception as e:
        print(f"[MONGODB GET RESTAURANTS ERR]: {e}")
        return []

# 2. PRODUCTS
def mongo_get_all_products() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    products = list(db.products.find({}))
    for p in products:
        p["_id"] = str(p["_id"])
    return products

def mongo_get_product_by_id(product_id: str) -> Optional[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return None
    p = db.products.find_one({"id": str(product_id)})
    if p and "_id" in p:
        p["_id"] = str(p["_id"])
    return p

def mongo_save_product(product_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return product_dict
    p_id = str(product_dict.get("id"))
    db.products.update_one(
        {"id": p_id},
        {"$set": product_dict},
        upsert=True
    )
    return product_dict

def mongo_delete_product(product_id: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean_id = str(product_id).strip()
    clauses = [
        {"id": clean_id},
        {"title": clean_id},
        {"_id": clean_id}
    ]
    if clean_id.isdigit():
        clauses.append({"id": int(clean_id)})
    try:
        from bson import ObjectId
        if ObjectId.is_valid(clean_id):
            clauses.append({"_id": ObjectId(clean_id)})
    except Exception:
        pass
    res = db.products.delete_many({"$or": clauses})
    return res.deleted_count > 0


# 3. ORDERS
def mongo_get_all_orders() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    orders = list(db.orders.find({}).sort("created_at", -1))
    for o in orders:
        o["_id"] = str(o["_id"])
    return orders

def mongo_get_user_orders(user_id: str) -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    clean_uid = str(user_id).strip().lower()
    raw_uid = str(user_id).strip()
    orders = list(db.orders.find({
        "$or": [
            {"user_id": clean_uid},
            {"userId": clean_uid},
            {"user_id": raw_uid},
            {"userId": raw_uid},
            {"delivery.email": clean_uid},
            {"delivery.phone": clean_uid},
            {"delivery.phone": raw_uid}
        ]
    }).sort("created_at", -1))
    for o in orders:
        o["_id"] = str(o["_id"])
    return orders

def mongo_save_order(order_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return order_dict
    o_id = str(order_dict.get("id"))
    if "created_at" not in order_dict:
        order_dict["created_at"] = datetime.datetime.utcnow().isoformat()
    db.orders.update_one(
        {"id": o_id},
        {"$set": order_dict},
        upsert=True
    )
    return order_dict

def mongo_update_order_status(order_id: str, new_status: str, cancelled_by: str = None, cancel_reason: str = None, cancelled_at: str = None) -> bool:
    db = get_mongo_db()
    if db is None: return False
    update_fields = {"status": new_status}
    if cancelled_by is not None: update_fields["cancelled_by"] = cancelled_by
    if cancel_reason is not None: update_fields["cancel_reason"] = cancel_reason
    if cancelled_at is not None: update_fields["cancelled_at"] = cancelled_at
    res = db.orders.update_one(
        {"id": str(order_id)},
        {"$set": update_fields}
    )
    return res.modified_count > 0

def mongo_delete_order(order_id: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean_id = str(order_id).strip()
    res = db.orders.delete_many({
        "$or": [
            {"id": clean_id},
            {"id": clean_id.upper()}
        ]
    })
    return res.deleted_count > 0

def mongo_clear_orders(scope: str = "all") -> int:
    db = get_mongo_db()
    if db is None: return 0
    if scope == "completed":
        res = db.orders.delete_many({"status": {"$in": ["Delivered", "Cancelled", "Refunded", "delivered", "cancelled"]}})
    else:
        res = db.orders.delete_many({})
    return res.deleted_count


# 4. CART & WISHLIST
def mongo_get_user_cart(user_id: str) -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    items = list(db.cart.find({"user_id": str(user_id)}))
    for i in items:
        i["_id"] = str(i["_id"])
    return items

def mongo_save_cart_item(user_id: str, product_id: str, quantity: int) -> bool:
    db = get_mongo_db()
    if db is None: return False
    db.cart.update_one(
        {"user_id": str(user_id), "product_id": str(product_id)},
        {"$set": {"quantity": quantity, "updated_at": datetime.datetime.utcnow().isoformat()}},
        upsert=True
    )
    return True

def mongo_clear_user_cart(user_id: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    res = db.cart.delete_many({"user_id": str(user_id)})
    return res.deleted_count > 0

def mongo_toggle_wishlist(user_id: str, product_id: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    uid = str(user_id)
    pid = str(product_id)
    existing = db.wishlist.find_one({"user_id": uid, "product_id": pid})
    if existing:
        db.wishlist.delete_one({"user_id": uid, "product_id": pid})
        return False
    else:
        db.wishlist.insert_one({"user_id": uid, "product_id": pid, "created_at": datetime.datetime.utcnow().isoformat()})
        return True

def mongo_get_user_wishlist(user_id: str) -> List[str]:
    db = get_mongo_db()
    if db is None: return []
    items = db.wishlist.find({"user_id": str(user_id)})
    return [i["product_id"] for i in items]


# 5. COUPONS & SERVICEABLE LOCATIONS
def mongo_get_all_coupons() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    coupons = list(db.coupons.find({}))
    for c in coupons:
        c["_id"] = str(c["_id"])
        c["discount_type"] = c.get("discount_type") or ("flat" if "FLAT" in str(c.get("description", "")).upper() else "percent")
        val = c.get("discount_value")
        if val is None:
            val = c.get("discount_percent") or c.get("discount") or 0.0
        c["discount_value"] = float(val)
        c["discount_percent"] = float(c.get("discount_percent") or (val if c["discount_type"] == "percent" else 0.0))
        c["min_order"] = float(c.get("min_order") or 0.0)
        c["usage_limit"] = str(c.get("usage_limit") or "unlimited")
        raw_used = c.get("used_by")
        if isinstance(raw_used, list):
            c["used_by"] = [str(u).lower() for u in raw_used]
        elif isinstance(raw_used, str) and raw_used.strip():
            try:
                import json
                c["used_by"] = json.loads(raw_used)
            except Exception:
                c["used_by"] = [u.strip().lower() for u in raw_used.split(",") if u.strip()]
        else:
            c["used_by"] = []
        c["target"] = str(c.get("target") or "everyone")
        c["target_user"] = str(c.get("target_user") or c.get("targetUser") or "")
        c["max_discount"] = float(c.get("max_discount") or 0.0)
        c["is_partner_code"] = bool(c.get("is_partner_code", False))
        c["partner_name"] = str(c.get("partner_name") or "")
        c["partner_shop_name"] = str(c.get("partner_shop_name") or "")
        c["partner_phone"] = str(c.get("partner_phone") or "")
        c["partner_city"] = str(c.get("partner_city") or "")
        c["partner_upi"] = str(c.get("partner_upi") or "")
        c["offer_enabled"] = bool(c.get("offer_enabled", True))
        c["milestone_target"] = max(1, int(c.get("milestone_target") or 20))
        c["milestone_reward_rupees"] = float(c.get("milestone_reward_rupees") if c.get("milestone_reward_rupees") is not None else 500.0)
        c["repeat_milestone"] = bool(c.get("repeat_milestone", True))
    return coupons

def mongo_save_coupon(coupon_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return coupon_dict
    code = coupon_dict.get("code", "").upper()
    db.coupons.update_one(
        {"code": code},
        {"$set": coupon_dict},
        upsert=True
    )
    return coupon_dict

def mongo_record_coupon_usage(code: str, username: str) -> bool:
    """Record that a specific user has redeemed a coupon."""
    db = get_mongo_db()
    if db is None or not code or not username: return False
    clean_code = str(code).strip().upper()
    clean_user = str(username).strip().lower()
    try:
        db.coupons.update_one(
            {"code": clean_code},
            {"$addToSet": {"used_by": clean_user}}
        )
        print(f"[MONGODB COUPON USED] Recorded usage of '{clean_code}' for @{clean_user}")
        return True
    except Exception as e:
        print(f"[MONGODB COUPON USAGE ERROR] {e}")
        return False

def mongo_delete_coupon(identifier: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean_id = str(identifier).strip()
    res = db.coupons.delete_many({
        "$or": [
            {"id": clean_id},
            {"code": clean_id.upper()},
            {"code": clean_id}
        ]
    })
    return res.deleted_count > 0

def mongo_get_all_locations() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    locations = list(db.locations.find({}))
    for l in locations:
        l["_id"] = str(l["_id"])
    return locations

def mongo_save_location(location_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return location_dict
    pincode = str(location_dict.get("pincode") or "").strip()
    city = str(location_dict.get("city") or location_dict.get("area") or "").strip()
    loc_id = str(location_dict.get("id") or "").strip()

    # Match strictly by village + pincode (or unique id) so multiple villages can share a pincode
    if city and pincode:
        query = {
            "pincode": pincode,
            "$or": [
                {"city": {"$regex": f"^{re.escape(city)}$", "$options": "i"}},
                {"area": {"$regex": f"^{re.escape(city)}$", "$options": "i"}}
            ]
        }
    elif loc_id:
        query = {"id": loc_id}
    else:
        query = {"pincode": pincode}

    db.locations.update_one(
        query,
        {"$set": location_dict},
        upsert=True
    )
    return location_dict

def mongo_delete_location(identifier: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean_id = str(identifier).strip()
    or_clauses = [
        {"id": clean_id},
        {"city": {"$regex": f"^{re.escape(clean_id)}$", "$options": "i"}},
        {"area": {"$regex": f"^{re.escape(clean_id)}$", "$options": "i"}}
    ]
    if len(clean_id) == 24:
        try:
            from bson import ObjectId
            or_clauses.append({"_id": ObjectId(clean_id)})
        except Exception:
            pass
    res = db.locations.delete_one({"$or": or_clauses})
    return res.deleted_count > 0

def mongo_get_all_categories() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    categories = list(db.categories.find({}))
    for c in categories:
        c["_id"] = str(c["_id"])
    return categories

def mongo_save_category(cat_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return cat_dict
    code = str(cat_dict.get("code")).lower()
    db.categories.update_one(
        {"code": code},
        {"$set": cat_dict},
        upsert=True
    )
    return cat_dict

def mongo_delete_category(identifier: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean_id = str(identifier).strip().lower()
    res = db.categories.delete_many({
        "$or": [
            {"id": clean_id},
            {"code": clean_id}
        ]
    })
    return res.deleted_count > 0

def mongo_get_all_refunds() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    refunds = list(db.refund_claims.find({}).sort("created_at", -1))
    for r in refunds:
        r["_id"] = str(r["_id"])
    return refunds

def mongo_save_refund(refund_dict: dict) -> Dict[str, Any]:
    db = get_mongo_db()
    if db is None: return refund_dict
    ref_id = str(refund_dict.get("id"))
    db.refund_claims.update_one(
        {"id": ref_id},
        {"$set": refund_dict},
        upsert=True
    )
    return refund_dict

def mongo_update_refund_status(refund_id: str, new_status: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    res = db.refund_claims.update_one(
        {"id": str(refund_id)},
        {"$set": {"status": new_status}}
    )
    return res.modified_count > 0

# 5. RESTAURANT / SUPPLIER STORE MANAGEMENT
def mongo_toggle_supplier_status(identifier: str, store_open: bool) -> bool:
    db = get_mongo_db()
    if db is None: return False
    clean = str(identifier).strip().lower()
    clean_esc = re.escape(clean)
    
    # 1. Update user store_open flag
    user = db.users.find_one({"$or": [
        {"username": {"$regex": f"^{clean_esc}$", "$options": "i"}},
        {"email": {"$regex": f"^{clean_esc}$", "$options": "i"}},
        {"supplier_company_name": {"$regex": f"^{clean_esc}$", "$options": "i"}},
        {"restaurant_name": {"$regex": f"^{clean_esc}$", "$options": "i"}}
    ]})
    
    db.users.update_many(
        {"$or": [
            {"username": {"$regex": f"^{clean_esc}$", "$options": "i"}},
            {"email": {"$regex": f"^{clean_esc}$", "$options": "i"}},
            {"supplier_company_name": {"$regex": f"^{clean_esc}$", "$options": "i"}},
            {"restaurant_name": {"$regex": f"^{clean_esc}$", "$options": "i"}}
        ]},
        {"$set": {"store_open": store_open}}
    )

    # 2. Update all products belonging to this supplier
    s_names = [clean, str(identifier).strip()]
    if user:
        if user.get("supplier_company_name"): s_names.append(user["supplier_company_name"])
        if user.get("restaurant_name"): s_names.append(user["restaurant_name"])
        if user.get("username"): s_names.append(user["username"])

    regex_pattern = "|".join([f"^{re.escape(n)}$" for n in set(s_names) if n])
    db.products.update_many(
        {"$or": [
            {"supplier_name": {"$regex": regex_pattern, "$options": "i"}},
            {"supplier_company_name": {"$regex": regex_pattern, "$options": "i"}},
            {"supplier_user_id": {"$in": [str(user.get("id")) if user else "", clean]}}
        ]},
        {"$set": {"store_open": store_open, "is_online": store_open}}
    )
    return True

def mongo_delete_restaurant(identifier: str, store_name: Optional[str] = None) -> Dict[str, int]:
    db = get_mongo_db()
    if db is None: return {"products_deleted": 0, "users_deleted": 0}
    clean = str(identifier).strip()
    clean_lower = clean.lower()
    clean_store = str(store_name or "").strip()

    names = {clean, clean_lower}
    if clean_store:
        names.add(clean_store)
        names.add(clean_store.lower())

    # Find the supplier user
    user_queries = [
        {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
        {"email": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
        {"supplier_company_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
        {"full_name": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
        {"id": clean},
        {"_id": clean}
    ]
    if clean.isdigit():
        user_queries.append({"id": int(clean)})
    try:
        from bson import ObjectId
        if ObjectId.is_valid(clean):
            user_queries.append({"_id": ObjectId(clean)})
    except Exception:
        pass

    if clean_store:
        user_queries.extend([
            {"username": {"$regex": f"^{re.escape(clean_store)}$", "$options": "i"}},
            {"supplier_company_name": {"$regex": f"^{re.escape(clean_store)}$", "$options": "i"}},
            {"full_name": {"$regex": f"^{re.escape(clean_store)}$", "$options": "i"}}
        ])
    users = list(db.users.find({"$or": user_queries}))

    for u in users:
        if u.get("username"): names.add(u["username"].strip())
        if u.get("supplier_company_name"): names.add(u["supplier_company_name"].strip())
        if u.get("full_name"): names.add(u["full_name"].strip())
        if u.get("id"): names.add(str(u["id"]))
        if u.get("_id"): names.add(str(u["_id"]))

    or_clauses = []
    for n in names:
        if not n: continue
        escaped = re.escape(n)
        or_clauses.extend([
            {"supplier_name": {"$regex": f"^{escaped}$", "$options": "i"}},
            {"supplierName": {"$regex": f"^{escaped}$", "$options": "i"}},
            {"supplier_company_name": {"$regex": f"^{escaped}$", "$options": "i"}},
            {"supplier_user_id": n},
            {"supplier_user_id": str(n)},
            {"supplier_id": n}
        ])
        if str(n).isdigit():
            or_clauses.append({"supplier_id": int(n)})

    prod_deleted = 0
    if or_clauses:
        prod_res = db.products.delete_many({"$or": or_clauses})
        prod_deleted = prod_res.deleted_count

    user_or = []
    for n in names:
        if not n: continue
        escaped = re.escape(n)
        user_or.extend([
            {"username": {"$regex": f"^{escaped}$", "$options": "i"}},
            {"supplier_company_name": {"$regex": f"^{escaped}$", "$options": "i"}},
            {"full_name": {"$regex": f"^{escaped}$", "$options": "i"}}
        ])
        if str(n).isdigit():
            user_or.append({"id": int(n)})
        try:
            from bson import ObjectId
            if ObjectId.is_valid(n):
                user_or.append({"_id": ObjectId(n)})
        except Exception:
            pass

    for u in users:
        if u.get("_id"):
            user_or.append({"_id": u["_id"]})

    PROTECTED_MONGO_USERS = {"arnav", "pranav", "banjos", "supplier", "admin", "yash", "yashpatil"}
    user_deleted = 0
    if user_or:
        # Exclude protected partner usernames
        user_res = db.users.delete_many({
            "$and": [
                {"$or": user_or},
                {"username": {"$nin": list(PROTECTED_MONGO_USERS)}}
            ]
        })
        user_deleted = user_res.deleted_count

    # Also clean suppliers collection
    supp_or = []
    for n in names:
        if not n: continue
        supp_or.append({"name": {"$regex": f"^{re.escape(n)}$", "$options": "i"}})
    if supp_or:
        db.suppliers.delete_many({"$or": supp_or})

    # Also clean supplier_availability collection
    avail_or = []
    for n in names:
        if not n: continue
        avail_or.append({"supplier_user_id": str(n)})
        if str(n).isdigit():
            avail_or.append({"supplier_user_id": int(n)})
    if avail_or:
        db.supplier_availability.delete_many({"$or": avail_or})

    return {"products_deleted": prod_deleted, "users_deleted": user_deleted}


# 9. SUPPLIER AVAILABILITY CALENDAR
def mongo_get_supplier_availability(supplier_user_id: Any) -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    entries = list(db.supplier_availability.find({"supplier_user_id": str(supplier_user_id)}))
    for e in entries:
        e["_id"] = str(e["_id"])
    return entries

def mongo_set_supplier_availability(supplier_user_id: Any, date: str, is_open: bool) -> Dict[str, Any]:
    db = get_mongo_db()
    data = {
        "supplier_user_id": str(supplier_user_id),
        "date": str(date),
        "is_open": bool(is_open),
        "updated_at": datetime.datetime.utcnow().isoformat()
    }
    if db is None: return data
    db.supplier_availability.update_one(
        {"supplier_user_id": str(supplier_user_id), "date": str(date)},
        {"$set": data},
        upsert=True
    )
    return data

def mongo_delete_supplier_availability(supplier_user_id: Any, date: str) -> bool:
    db = get_mongo_db()
    if db is None: return False
    res = db.supplier_availability.delete_one({"supplier_user_id": str(supplier_user_id), "date": str(date)})
    return res.deleted_count > 0

def mongo_get_all_availabilities() -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None: return []
    entries = list(db.supplier_availability.find({}))
    for e in entries:
        e["_id"] = str(e["_id"])
    return entries

# 7. IMAGE STORAGE (MONGODB ATLAS)
def mongo_save_image(image_id: str, filename: str, content_type: str, image_bytes: bytes, uploaded_by: Optional[str] = None) -> Dict[str, Any]:
    """Store image binary directly in MongoDB Atlas collection."""
    import bson
    db = get_mongo_db()
    data = {
        "id": image_id,
        "filename": filename,
        "content_type": content_type,
        "data": bson.Binary(image_bytes),
        "size": len(image_bytes),
        "uploaded_by": uploaded_by,
        "created_at": datetime.datetime.utcnow().isoformat()
    }
    if db is not None:
        db.images.update_one(
            {"id": image_id},
            {"$set": data},
            upsert=True
        )
        print(f"[MONGODB IMAGE SAVED] Image '{image_id}' ({len(image_bytes)} bytes) stored in MongoDB Atlas!")
    return {
        "id": image_id,
        "filename": filename,
        "content_type": content_type,
        "size": len(image_bytes)
    }

def mongo_get_image(image_id: str) -> Optional[Dict[str, Any]]:
    """Retrieve image binary from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return None
    clean_id = str(image_id).strip()
    doc = db.images.find_one({"id": clean_id})
    if not doc:
        doc = db.images.find_one({"filename": clean_id})
    if not doc and "." in clean_id:
        doc = db.images.find_one({"id": clean_id.split(".")[0]})
    return doc

# 8. VISITOR ANALYTICS (MONGODB ATLAS)
def mongo_save_visitor(visitor_dict: Dict[str, Any]) -> None:
    """Record site visit in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return
    try:
        db.site_visitors.insert_one(visitor_dict)
    except Exception as e:
        print(f"[MONGODB VISITOR LOG NOTICE] {e}")

def mongo_get_visitors(start_date: Optional[str] = None, end_date: Optional[str] = None) -> List[Dict[str, Any]]:
    """Retrieve visitors from MongoDB Atlas with optional date range."""
    db = get_mongo_db()
    if db is None: return []
    query = {}
    if start_date and end_date:
        query["date"] = {"$gte": start_date, "$lte": end_date}
    elif start_date:
        query["date"] = {"$gte": start_date}
    elif end_date:
        query["date"] = {"$lte": end_date}
    try:
        visitors = list(db.site_visitors.find(query, {"_id": 0}))
        return visitors
    except Exception as e:
        print(f"[MONGODB GET VISITORS NOTICE] {e}")
        return []

# 9. DELIVERY SETTINGS (MONGODB ATLAS)
def mongo_save_delivery_settings(settings_dict: Dict[str, Any]) -> None:
    """Save delivery settings in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return
    try:
        data = {**settings_dict, "id": "global_delivery_settings", "updated_at": datetime.datetime.utcnow().isoformat()}
        db.delivery_settings.update_one(
            {"id": "global_delivery_settings"},
            {"$set": data},
            upsert=True
        )
    except Exception as e:
        print(f"[MONGODB DELIVERY SETTINGS NOTICE] {e}")

def mongo_get_delivery_settings() -> Optional[Dict[str, Any]]:
    """Get delivery settings from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return None
    try:
        doc = db.delivery_settings.find_one({"id": "global_delivery_settings"}, {"_id": 0})
        return doc
    except Exception as e:
        print(f"[MONGODB GET DELIVERY SETTINGS NOTICE] {e}")
        return None

# ==============================================================================
# 10. BLOCKED CONTACTS (FRAUD SHIELD / CANCELLATION RESTRICTION)
# ==============================================================================
def mongo_clean_phone(phone: Optional[str]) -> str:
    if not phone: return ""
    import re
    digits = re.sub(r"\D", "", str(phone))
    return digits[-10:] if len(digits) >= 10 else digits

def mongo_get_all_blocked_contacts() -> List[Dict[str, Any]]:
    """Fetch all blocked contacts from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return []
    try:
        cursor = db.blocked_contacts.find().sort("created_at", -1)
        res = []
        for doc in cursor:
            doc["id"] = str(doc.get("_id"))
            doc["_id"] = str(doc.get("_id"))
            res.append(doc)
        return res
    except Exception as e:
        print(f"[MONGODB BLOCKED CONTACTS GET NOTICE] {e}")
        return []

def mongo_save_blocked_contact(data: dict) -> Dict[str, Any]:
    """Block a mobile number or email address in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return data
    try:
        phone_clean = mongo_clean_phone(data.get("phone"))
        email_clean = str(data.get("email", "")).strip().lower()
        now_iso = datetime.datetime.utcnow().isoformat()

        record = {
            "phone": phone_clean,
            "raw_phone": str(data.get("phone", "")).strip(),
            "email": email_clean,
            "reason": str(data.get("reason", "Repeated order cancellations")),
            "blocked_by": str(data.get("blocked_by", "admin")),
            "created_at": str(data.get("created_at", now_iso))
        }

        # Query filter to avoid duplicates
        query_parts = []
        if phone_clean:
            query_parts.append({"phone": phone_clean})
        if email_clean:
            query_parts.append({"email": email_clean})

        if query_parts:
            query = {"$or": query_parts}
            db.blocked_contacts.update_one(query, {"$set": record}, upsert=True)
            saved = db.blocked_contacts.find_one(query)
            if saved:
                record["id"] = str(saved["_id"])
                record["_id"] = str(saved["_id"])
        else:
            ins = db.blocked_contacts.insert_one(record)
            record["id"] = str(ins.inserted_id)
            record["_id"] = str(ins.inserted_id)

        return record
    except Exception as e:
        print(f"[MONGODB SAVE BLOCKED CONTACT NOTICE] {e}")
        return data

def mongo_delete_blocked_contact(identifier: str) -> bool:
    """Unblock a contact by ID, phone, or email in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return False
    try:
        from bson import ObjectId
        ident_str = str(identifier).strip()
        phone_clean = mongo_clean_phone(ident_str)
        email_clean = ident_str.lower()

        or_conditions = [
            {"email": email_clean},
            {"raw_phone": ident_str}
        ]
        if phone_clean:
            or_conditions.append({"phone": phone_clean})
        if ObjectId.is_valid(ident_str):
            or_conditions.append({"_id": ObjectId(ident_str)})

        res = db.blocked_contacts.delete_many({"$or": or_conditions})
        return res.deleted_count > 0
    except Exception as e:
        print(f"[MONGODB DELETE BLOCKED CONTACT NOTICE] {e}")
        return False

def mongo_is_contact_blocked(phone: Optional[str] = None, email: Optional[str] = None) -> bool:
    """Check if a phone number or email address is currently blocked in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None: return False
    try:
        phone_clean = mongo_clean_phone(phone)
        email_clean = str(email or "").strip().lower()
        if not phone_clean and not email_clean:
            return False

        conditions = []
        if phone_clean:
            conditions.append({"phone": phone_clean})
            conditions.append({"raw_phone": phone_clean})
        if email_clean:
            conditions.append({"email": email_clean})

        doc = db.blocked_contacts.find_one({"$or": conditions})
        return doc is not None
    except Exception as e:
        print(f"[MONGODB IS BLOCKED NOTICE] {e}")
        return False




# ==============================================================================
# 14. BANNER POSTERS (PROMOTIONAL CAROUSEL SLIDES - SEPARATE MONGODB SECTION)
# ==============================================================================

def mongo_get_banner_posters() -> List[Dict[str, Any]]:
    """Retrieve all promotional banner posters from the dedicated banner_posters collection in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return []
    try:
        cursor = db.banner_posters.find().sort("order", 1)
        posters = []
        for doc in cursor:
            doc["_id"] = str(doc["_id"])
            posters.append(doc)
        return posters
    except Exception as e:
        print(f"[MONGODB GET BANNER POSTERS NOTICE] {e}")
        return []

def mongo_save_banner_poster(poster_dict: dict) -> Dict[str, Any]:
    """Insert or update a promotional banner poster in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return poster_dict
    try:
        poster_id = str(poster_dict.get("id") or poster_dict.get("_id") or f"slide_{int(datetime.datetime.utcnow().timestamp())}")
        poster_dict["id"] = poster_id
        poster_dict["updated_at"] = datetime.datetime.utcnow().isoformat()
        if "active" not in poster_dict:
            poster_dict["active"] = True

        save_data = {k: v for k, v in poster_dict.items() if k != "_id"}
        db.banner_posters.update_one(
            {"id": poster_id},
            {"$set": save_data},
            upsert=True
        )
        return poster_dict
    except Exception as e:
        print(f"[MONGODB SAVE BANNER POSTER NOTICE] {e}")
        return poster_dict

def mongo_save_all_banner_posters(posters_list: List[dict]) -> bool:
    """Save or replace all promotional banner posters in MongoDB Atlas in the dedicated banner_posters collection."""
    db = get_mongo_db()
    if db is None:
        return False
    try:
        db.banner_posters.delete_many({})
        for idx, item in enumerate(posters_list):
            clean = dict(item)
            if "_id" in clean:
                del clean["_id"]
            if "id" not in clean or not clean["id"]:
                clean["id"] = f"slide_{idx+1}_{int(datetime.datetime.utcnow().timestamp())}"
            clean["order"] = idx + 1
            is_active = clean.get("status") != "offline" if "status" in clean else bool(clean.get("active", True))
            clean["active"] = is_active
            clean["status"] = clean.get("status", "online" if is_active else "offline")
            clean["showButton"] = bool(clean.get("showButton", True)) if "showButton" in clean else bool(clean.get("btnText"))
            clean["updated_at"] = datetime.datetime.utcnow().isoformat()
            db.banner_posters.insert_one(clean)
        return True
    except Exception as e:
        print(f"[MONGODB SAVE ALL BANNER POSTERS NOTICE] {e}")
        return False

def mongo_delete_banner_poster(poster_id: str) -> bool:
    """Delete a promotional banner poster from MongoDB Atlas by its ID."""
    db = get_mongo_db()
    if db is None:
        return False
    try:
        res = db.banner_posters.delete_one({"id": str(poster_id).strip()})
        return res.deleted_count > 0
    except Exception as e:
        print(f"[MONGODB DELETE BANNER POSTER NOTICE] {e}")
        return False


def mongo_get_announcement() -> Optional[Dict[str, Any]]:
    """Retrieve active website announcement notice from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return None
    try:
        doc = db.site_announcements.find_one({"key": "website_notice"})
        if doc and "_id" in doc:
            doc["_id"] = str(doc["_id"])
        return doc
    except Exception as e:
        print(f"[MONGODB GET ANNOUNCEMENT ERR]: {e}")
        return None

def mongo_update_announcement(data: dict) -> bool:
    """Upsert website announcement notice in MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return False
    try:
        payload = {
            "key": "website_notice",
            "is_enabled": bool(data.get("is_enabled", False)),
            "message": str(data.get("message", "")).strip(),
            "badge_text": str(data.get("badge_text", "ANNOUNCEMENT")).strip(),
            "display_type": str(data.get("display_type", "scrolling")).strip(),
            "color_theme": str(data.get("color_theme", "emerald")).strip(),
            "updated_at": datetime.datetime.utcnow().isoformat()
        }
        db.site_announcements.update_one(
            {"key": "website_notice"},
            {"$set": payload},
            upsert=True
        )
        return True
    except Exception as e:
        print(f"[MONGODB UPDATE ANNOUNCEMENT ERR]: {e}")
        return False


# ============================================================
# PUSH SUBSCRIPTION PERSISTENCE IN MONGODB ATLAS
# ============================================================
def mongo_save_push_subscription(data: dict) -> bool:
    """Upsert push subscription in MongoDB Atlas collection 'push_subscriptions'."""
    db = get_mongo_db()
    if db is None:
        return False
    try:
        endpoint = data.get("endpoint")
        if not endpoint:
            return False
        doc = {
            "endpoint": endpoint,
            "p256dh": data.get("p256dh", ""),
            "auth": data.get("auth", ""),
            "role": data.get("role", "customer"),
            "username": (data.get("username") or "").lower().strip() or None,
            "user_agent": data.get("user_agent", ""),
            "updated_at": datetime.datetime.utcnow().isoformat()
        }
        db.push_subscriptions.update_one(
            {"endpoint": endpoint},
            {"$set": doc},
            upsert=True
        )
        return True
    except Exception as e:
        print(f"[MONGODB SAVE PUSH SUB ERR]: {e}")
        return False

def mongo_get_all_push_subscriptions() -> list:
    """Retrieve all active push subscriptions from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return []
    try:
        cursor = db.push_subscriptions.find({})
        results = []
        for doc in cursor:
            if "_id" in doc:
                doc["_id"] = str(doc["_id"])
            results.append(doc)
        return results
    except Exception as e:
        print(f"[MONGODB GET PUSH SUBS ERR]: {e}")
        return []

def mongo_delete_push_subscription(endpoint: str) -> bool:
    """Delete an expired push subscription from MongoDB Atlas."""
    db = get_mongo_db()
    if db is None:
        return False
    try:
        res = db.push_subscriptions.delete_one({"endpoint": endpoint})
        return res.deleted_count > 0
    except Exception as e:
        print(f"[MONGODB DELETE PUSH SUB ERR]: {e}")
        return False


def mongo_delete_legacy_native_subs_for_user(username: str) -> int:
    """Remove obsolete pre-FCM `https://native.dropzyy.app/` records for a user once FCM registers."""
    db = get_mongo_db()
    if db is None or not username:
        return 0
    try:
        res = db.push_subscriptions.delete_many({
            "username": str(username).lower().strip(),
            "endpoint": {"$regex": r"^https://native\.dropzyy\.app/"}
        })
        return int(res.deleted_count or 0)
    except Exception as e:
        print(f"[MONGODB CLEANUP LEGACY PUSH ERR]: {e}")
        return 0


# ==============================================================================
# 11. PRODUCT RATINGS & CUSTOMER REVIEWS (MONGODB ATLAS)
# ==============================================================================
_REAL_RATING_FLAG_KEY = "real_customer_ratings_v1"

def _normalize_rating_product_id(product_id: str) -> str:
    clean = str(product_id or "").strip()
    return re.sub(r"__v_.*$", "", clean)

def compute_product_rating_summary(
    product_id: str,
    entries: List[Dict[str, Any]],
    current_user_id: Optional[str] = None,
    current_username: Optional[str] = None
) -> Dict[str, Any]:
    """Compute true average rating, count, star breakdown, and caller's own rating."""
    clean_pid = _normalize_rating_product_id(product_id)
    breakdown = {"5": 0, "4": 0, "3": 0, "2": 0, "1": 0}
    total_score = 0.0
    normalized: List[Dict[str, Any]] = []
    cur_uid = str(current_user_id or "").strip().lower()
    cur_uname = str(current_username or "").strip().lower()
    user_entry = None

    for raw in (entries or []):
        try:
            r_val = float(raw.get("rating", 0))
        except Exception:
            continue
        if r_val < 1.0 or r_val > 5.0:
            continue
        star_bucket = str(max(1, min(5, int(round(r_val)))))
        breakdown[star_bucket] += 1
        total_score += r_val
        entry = {
            "id": str(raw.get("id") or raw.get("_id") or f"{clean_pid}::{raw.get('user_id', '')}"),
            "product_id": clean_pid,
            "user_id": str(raw.get("user_id") or ""),
            "username": str(raw.get("username") or "") or None,
            "reviewer_name": str(raw.get("reviewer_name") or raw.get("username") or "Customer"),
            "rating": round(r_val, 1),
            "review": str(raw.get("review") or "").strip(),
            "verified_purchase": bool(raw.get("verified_purchase", False)),
            "created_at": str(raw.get("created_at") or ""),
            "updated_at": str(raw.get("updated_at") or raw.get("created_at") or ""),
        }
        normalized.append(entry)
        e_uid = entry["user_id"].strip().lower()
        e_uname = str(entry["username"] or "").strip().lower()
        if (cur_uid and e_uid == cur_uid) or (cur_uname and e_uname == cur_uname):
            user_entry = entry

    normalized.sort(key=lambda x: x.get("updated_at") or x.get("created_at") or "", reverse=True)
    count = len(normalized)
    avg = round(total_score / count, 1) if count > 0 else 0.0
    return {
        "product_id": clean_pid,
        "average_rating": avg,
        "reviews_count": count,
        "breakdown": breakdown,
        "user_rating": user_entry,
        "ratings": normalized,
    }

def _read_mongo_ratings(query: Dict[str, Any]) -> List[Dict[str, Any]]:
    db = get_mongo_db()
    if db is None:
        return []
    try:
        docs = list(db.product_ratings.find(query).sort("updated_at", -1))
        for d in docs:
            d["_id"] = str(d["_id"])
            if not d.get("id"):
                d["id"] = d["_id"]
        return docs
    except Exception as e:
        print(f"[MONGODB GET PRODUCT RATINGS ERR]: {e}")
        return []

def mongo_get_product_ratings(product_id: str) -> List[Dict[str, Any]]:
    return _read_mongo_ratings({"product_id": _normalize_rating_product_id(product_id)})

def mongo_get_all_product_ratings() -> List[Dict[str, Any]]:
    return _read_mongo_ratings({})

def mongo_recompute_and_apply_product_rating(product_id: str) -> tuple:
    """Aggregate real ratings from MongoDB `product_ratings` and update `products`."""
    db = get_mongo_db()
    if db is None:
        return 0.0, 0
    clean_pid = _normalize_rating_product_id(product_id)
    docs = mongo_get_product_ratings(clean_pid)
    summary = compute_product_rating_summary(clean_pid, docs)
    avg = float(summary["average_rating"])
    cnt = int(summary["reviews_count"])
    try:
        db.products.update_many(
            {"id": clean_pid},
            {"$set": {"rating": avg, "reviews_count": cnt}}
        )
    except Exception as e:
        print(f"[MONGODB UPDATE PRODUCT RATING ERR]: {e}")
    return avg, cnt

def mongo_upsert_product_rating(rating_doc: Dict[str, Any]) -> tuple:
    db = get_mongo_db()
    if db is None:
        return rating_doc, 0.0, 0
    clean_pid = _normalize_rating_product_id(rating_doc.get("product_id", ""))
    uid = str(rating_doc.get("user_id") or "").strip()
    now_str = datetime.datetime.utcnow().isoformat()
    doc_id = f"{clean_pid}::{uid}"
    try:
        existing = db.product_ratings.find_one({"product_id": clean_pid, "user_id": uid})
        created_at = (existing.get("created_at") if existing else None) or now_str
        payload = {
            "id": str(rating_doc.get("id") or (existing.get("id") if existing else None) or doc_id),
            "product_id": clean_pid,
            "user_id": uid,
            "username": rating_doc.get("username"),
            "reviewer_name": str(rating_doc.get("reviewer_name") or "Customer"),
            "rating": float(rating_doc.get("rating", 5.0)),
            "review": str(rating_doc.get("review") or "").strip(),
            "verified_purchase": bool(rating_doc.get("verified_purchase", False)),
            "created_at": created_at,
            "updated_at": now_str,
        }
        db.product_ratings.update_one(
            {"product_id": clean_pid, "user_id": uid},
            {"$set": payload},
            upsert=True
        )
        avg, cnt = mongo_recompute_and_apply_product_rating(clean_pid)
        return payload, avg, cnt
    except Exception as e:
        print(f"[MONGODB UPSERT PRODUCT RATING ERR]: {e}")
        return rating_doc, 0.0, 0

def mongo_delete_product_rating(product_id: str, user_id: Optional[str] = None, rating_id: Optional[str] = None) -> tuple:
    db = get_mongo_db()
    if db is None:
        return False, 0.0, 0
    clean_pid = _normalize_rating_product_id(product_id)
    try:
        clauses: List[Dict[str, Any]] = []
        if user_id:
            clauses.append({"product_id": clean_pid, "user_id": str(user_id).strip()})
        if rating_id:
            clean_rid = str(rating_id).strip()
            clauses.append({"product_id": clean_pid, "id": clean_rid})
            try:
                from bson import ObjectId
                if ObjectId.is_valid(clean_rid):
                    clauses.append({"product_id": clean_pid, "_id": ObjectId(clean_rid)})
            except Exception:
                pass
        if not clauses:
            return False, 0.0, 0
        res = db.product_ratings.delete_many({"$or": clauses})
        avg, cnt = mongo_recompute_and_apply_product_rating(clean_pid)
        return res.deleted_count > 0, avg, cnt
    except Exception as e:
        print(f"[MONGODB DELETE PRODUCT RATING ERR]: {e}")
        return False, 0.0, 0

def mongo_has_verified_purchase(product_id: str, user_identifiers: List[str]) -> bool:
    db = get_mongo_db()
    if db is None:
        return False
    clean_pid = _normalize_rating_product_id(product_id)
    clean_ids = [str(x).strip() for x in (user_identifiers or []) if str(x or "").strip()]
    clean_ids_lower = {x.lower() for x in clean_ids}
    if not clean_pid or not clean_ids_lower:
        return False
    try:
        orders = list(db.orders.find({"user_id": {"$in": clean_ids}}, {"status": 1, "items": 1, "items_json": 1, "user_id": 1}))
        for ord_doc in orders:
            status_val = str(ord_doc.get("status") or "").strip().lower()
            if status_val == "cancelled":
                continue
            raw_items = ord_doc.get("items")
            if raw_items is None and ord_doc.get("items_json"):
                try:
                    import json
                    raw_items = json.loads(ord_doc.get("items_json") or "[]")
                except Exception:
                    raw_items = []
            for item in (raw_items or []):
                if not isinstance(item, dict):
                    continue
                item_pid = _normalize_rating_product_id(item.get("baseProductId") or item.get("product_id") or item.get("id") or "")
                if item_pid == clean_pid:
                    return True
    except Exception as e:
        print(f"[MONGODB VERIFIED PURCHASE CHECK ERR]: {e}")
    return False

def mongo_sync_real_product_ratings() -> Dict[str, int]:
    """One-time migration resetting legacy hardcoded product ratings to 0 unless backed by real reviews."""
    db = get_mongo_db()
    if db is None:
        return {"updated": 0}
    try:
        flag = db.system_flags.find_one({"flag_key": _REAL_RATING_FLAG_KEY})
        if flag and flag.get("flag_value") == "done":
            return {"updated": 0}

        grouped: Dict[str, List[float]] = {}
        for r in db.product_ratings.find({}, {"product_id": 1, "rating": 1}):
            pid = _normalize_rating_product_id(r.get("product_id", ""))
            if not pid:
                continue
            try:
                val = float(r.get("rating", 0))
            except Exception:
                continue
            if 1.0 <= val <= 5.0:
                grouped.setdefault(pid, []).append(val)

        res_zero = db.products.update_many(
            {"id": {"$nin": list(grouped.keys())}},
            {"$set": {"rating": 0.0, "reviews_count": 0}}
        )
        updated = int(getattr(res_zero, "modified_count", 0) or 0)
        for pid, vals in grouped.items():
            avg = round(sum(vals) / len(vals), 1)
            cnt = len(vals)
            db.products.update_many({"id": pid}, {"$set": {"rating": avg, "reviews_count": cnt}})
            updated += 1

        db.system_flags.update_one(
            {"flag_key": _REAL_RATING_FLAG_KEY},
            {"$set": {"flag_key": _REAL_RATING_FLAG_KEY, "flag_value": "done", "updated_at": datetime.datetime.utcnow().isoformat()}},
            upsert=True
        )
        return {"updated": updated}
    except Exception as e:
        print(f"[MONGODB REAL RATINGS MIGRATION ERR]: {e}")
        return {"updated": 0}
