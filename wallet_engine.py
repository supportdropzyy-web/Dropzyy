"""
Dropzyy Coins & COD-Safe Wallet Engine
Dual-persisted across SQLite (local/test) and MongoDB Atlas (production Render).
"""
import datetime
import math
import uuid
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy.orm import Session

import models
import mongo_db

FOOD_CATEGORY_KEYWORDS = {
    "biryani", "pizza", "burgers", "burger", "chinese", "rolls", "desserts",
    "dessert", "thali", "paratha", "breakfast", "south indian", "fast food",
    "starters", "beverages", "snacks", "curry", "indian", "cake", "bakery",
    "momos", "shawarma", "noodles", "pasta", "sandwich", "ice cream", "food",
    "meals", "combos", "combo", "tiffin", "restaurant",
}

KIRANA_CATEGORY_KEYWORDS = {
    "staples", "pulses", "grains", "atta", "rice", "oil", "ghee", "masala",
    "spices", "kirana", "grocery", "dairy", "milk", "household", "cleaning",
    "personal care", "personal_care", "parchi", "mandi", "sugar", "tea",
    "biscuits", "soaps", "shampoo", "toothpaste",
}


def _now_utc() -> datetime.datetime:
    return datetime.datetime.utcnow()


def _iso(dt: Optional[datetime.datetime] = None) -> str:
    return (dt or _now_utc()).strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse_iso(val: Optional[str]) -> Optional[datetime.datetime]:
    s = str(val or "").strip()
    if not s:
        return None
    try:
        if s.endswith("Z"):
            s = s[:-1]
        if "+" in s:
            s = s.split("+", 1)[0]
        return datetime.datetime.fromisoformat(s)
    except Exception:
        return None


def normalize_user_key(raw: Any) -> str:
    return str(raw or "").strip().lower()


def _is_mandi_supplier_item(item: Dict[str, Any]) -> bool:
    s_comp = str(item.get("supplier_company_name") or "").strip().lower()
    s_name = str(item.get("supplier_name") or item.get("supplierName") or "").strip().lower()
    iid = str(item.get("baseProductId") or item.get("product_id") or item.get("id") or "").strip().lower()
    for label in (s_comp, s_name):
        if label in ("dropzyy", "dropzyy direct", "dropzyy direct mandi", "dropzyymandi", "dropzyy_direct", "mandi"):
            return True
    if not s_comp and not s_name and (iid.startswith("km_") or iid.startswith("mandi_")):
        return True
    return False


def _is_food_item(item: Dict[str, Any]) -> bool:
    s_type = str(item.get("store_type") or "").strip().lower()
    if s_type == "restaurant":
        return True
    if s_type == "kirana":
        return False
    if _is_mandi_supplier_item(item):
        return False
    cat = str(item.get("category") or "").strip().lower()
    if any(k in cat for k in KIRANA_CATEGORY_KEYWORDS):
        return False
    if any(k in cat for k in FOOD_CATEGORY_KEYWORDS):
        return True
    sup = str(item.get("supplier_company_name") or item.get("supplier_name") or "").strip().lower()
    if any(k in sup for k in ("kitchen", "tadka", "biryani", "hotel", "dhaba", "cafe", "pizza", "burger", "restaurant")):
        return True
    return False


# ==============================================================================
# CONFIGURATION (SQLite + MongoDB Dual Sync)
# ==============================================================================
DEFAULT_WALLET_CONFIG: Dict[str, Any] = {
    "is_enabled": True,
    "coins_per_rupee": 10,
    "food_cashback_percent": 5.0,
    "food_max_rupees_per_order": 25.0,
    "kirana_cashback_percent": 2.0,
    "kirana_max_rupees_per_order": 15.0,
    "credit_only_after_delivered": True,
    "exclude_deal_items": True,
    "exclude_mandi_earn": True,
    "min_order_value_redeem": 199.0,
    "max_redeem_percent": 15.0,
    "max_redeem_rupees_per_order": 30.0,
    "coin_expiry_days": 60,
    "allow_stacking_with_coupon": False,
    "signup_bonus_coins": 100,
    "referral_bonus_coins": 200,
    "auto_refund_on_cancel": True,
    "allow_p2p_transfer": False,
    "p2p_min_transfer_coins": 50,
    "p2p_daily_limit_coins": 200,
    "p2p_require_delivered_order": True,
}


def _config_row_to_dict(row: models.WalletConfig) -> Dict[str, Any]:
    return {
        "is_enabled": bool(row.is_enabled),
        "coins_per_rupee": max(1, int(row.coins_per_rupee or 10)),
        "food_cashback_percent": float(row.food_cashback_percent or 0.0),
        "food_max_rupees_per_order": float(row.food_max_rupees_per_order or 0.0),
        "kirana_cashback_percent": float(row.kirana_cashback_percent or 0.0),
        "kirana_max_rupees_per_order": float(row.kirana_max_rupees_per_order or 0.0),
        "credit_only_after_delivered": bool(row.credit_only_after_delivered),
        "exclude_deal_items": bool(row.exclude_deal_items),
        "exclude_mandi_earn": bool(row.exclude_mandi_earn),
        "min_order_value_redeem": float(row.min_order_value_redeem or 0.0),
        "max_redeem_percent": float(row.max_redeem_percent or 0.0),
        "max_redeem_rupees_per_order": float(row.max_redeem_rupees_per_order or 0.0),
        "coin_expiry_days": max(1, int(row.coin_expiry_days or 60)),
        "allow_stacking_with_coupon": bool(row.allow_stacking_with_coupon),
        "signup_bonus_coins": max(0, int(row.signup_bonus_coins or 0)),
        "referral_bonus_coins": max(0, int(row.referral_bonus_coins or 0)),
        "auto_refund_on_cancel": bool(row.auto_refund_on_cancel),
        "allow_p2p_transfer": bool(row.allow_p2p_transfer),
        "p2p_min_transfer_coins": max(1, int(row.p2p_min_transfer_coins or 50)),
        "p2p_daily_limit_coins": max(1, int(row.p2p_daily_limit_coins or 200)),
        "p2p_require_delivered_order": bool(row.p2p_require_delivered_order),
        "updated_at": row.updated_at.isoformat() if row.updated_at else _iso(),
    }


def get_wallet_config(db: Session) -> Dict[str, Any]:
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                doc = mdb.wallet_config.find_one({"_id": "global"}, {"_id": 0})
                if doc:
                    merged = {**DEFAULT_WALLET_CONFIG, **doc}
                    merged["coins_per_rupee"] = max(1, int(merged.get("coins_per_rupee") or 10))
                    return merged
        except Exception as e:
            print(f"[WALLET MONGO CONFIG READ ERR]: {e}")

    row = db.query(models.WalletConfig).first()
    if not row:
        row = models.WalletConfig(**DEFAULT_WALLET_CONFIG)
        db.add(row)
        db.commit()
        db.refresh(row)
    cfg = _config_row_to_dict(row)
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_config.update_one({"_id": "global"}, {"$set": cfg}, upsert=True)
        except Exception:
            pass
    return cfg


def save_wallet_config(payload: Dict[str, Any], db: Session) -> Dict[str, Any]:
    row = db.query(models.WalletConfig).first()
    if not row:
        row = models.WalletConfig(**DEFAULT_WALLET_CONFIG)
        db.add(row)
    for k in DEFAULT_WALLET_CONFIG:
        if k in payload and payload[k] is not None:
            setattr(row, k, payload[k])
    row.updated_at = _now_utc()
    db.commit()
    db.refresh(row)
    cfg = _config_row_to_dict(row)
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_config.update_one({"_id": "global"}, {"$set": cfg}, upsert=True)
        except Exception as e:
            print(f"[WALLET MONGO CONFIG SAVE ERR]: {e}")
    return cfg


# ==============================================================================
# BUCKET & LEDGER STORAGE HELPERS (SQLite + MongoDB Dual Sync)
# ==============================================================================
def _bucket_to_dict(b: models.WalletRewardBucket) -> Dict[str, Any]:
    return {
        "bucket_uid": b.bucket_uid,
        "user_key": b.user_key,
        "bucket_type": b.bucket_type,
        "coins_initial": int(b.coins_initial or 0),
        "coins_remaining": int(b.coins_remaining or 0),
        "status": b.status,
        "min_order_amount": float(b.min_order_amount or 0.0),
        "is_transferable": bool(b.is_transferable),
        "expires_at": b.expires_at,
        "source_order_id": b.source_order_id,
        "note": b.note or "",
        "created_by": b.created_by,
        "created_at": b.created_at,
    }


def _txn_to_dict(t: models.WalletTransaction) -> Dict[str, Any]:
    return {
        "txn_id": t.txn_id,
        "user_key": t.user_key,
        "txn_type": t.txn_type,
        "coins_delta": int(t.coins_delta or 0),
        "rupees_value": float(t.rupees_value or 0.0),
        "status": t.status,
        "min_order_amount": float(t.min_order_amount or 0.0),
        "order_id": t.order_id,
        "peer_user_key": t.peer_user_key,
        "bucket_uid": t.bucket_uid,
        "note": t.note or "",
        "actor": t.actor,
        "created_at": t.created_at,
    }


def _upsert_bucket(data: Dict[str, Any], db: Session) -> Dict[str, Any]:
    uid = str(data["bucket_uid"])
    row = db.query(models.WalletRewardBucket).filter(models.WalletRewardBucket.bucket_uid == uid).first()
    if not row:
        row = models.WalletRewardBucket(
            bucket_uid=uid,
            user_key=normalize_user_key(data["user_key"]),
            bucket_type=str(data.get("bucket_type") or "earned"),
            coins_initial=int(data.get("coins_initial") or 0),
            coins_remaining=int(data.get("coins_remaining") or 0),
            status=str(data.get("status") or "active"),
            min_order_amount=float(data.get("min_order_amount") or 0.0),
            is_transferable=bool(data.get("is_transferable", False)),
            expires_at=data.get("expires_at"),
            source_order_id=data.get("source_order_id"),
            note=str(data.get("note") or ""),
            created_by=data.get("created_by"),
            created_at=str(data.get("created_at") or _iso()),
        )
        db.add(row)
    else:
        for k in ("coins_remaining", "status", "expires_at", "note"):
            if k in data:
                setattr(row, k, data[k])
    db.commit()
    db.refresh(row)
    out = _bucket_to_dict(row)
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_buckets.update_one({"bucket_uid": uid}, {"$set": out}, upsert=True)
        except Exception as e:
            print(f"[WALLET MONGO BUCKET ERR]: {e}")
    return out


def _record_txn(data: Dict[str, Any], db: Session) -> Dict[str, Any]:
    tid = str(data.get("txn_id") or f"WTX-{uuid.uuid4().hex[:10].upper()}")
    existing = db.query(models.WalletTransaction).filter(models.WalletTransaction.txn_id == tid).first()
    if existing:
        return _txn_to_dict(existing)
    row = models.WalletTransaction(
        txn_id=tid,
        user_key=normalize_user_key(data["user_key"]),
        txn_type=str(data["txn_type"]),
        coins_delta=int(data.get("coins_delta") or 0),
        rupees_value=round(float(data.get("rupees_value") or 0.0), 2),
        status=str(data.get("status") or "completed"),
        min_order_amount=float(data.get("min_order_amount") or 0.0),
        order_id=data.get("order_id"),
        peer_user_key=normalize_user_key(data.get("peer_user_key")) or None,
        bucket_uid=data.get("bucket_uid"),
        note=str(data.get("note") or ""),
        actor=data.get("actor"),
        created_at=str(data.get("created_at") or _iso()),
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    out = _txn_to_dict(row)
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_transactions.update_one({"txn_id": tid}, {"$set": out}, upsert=True)
        except Exception as e:
            print(f"[WALLET MONGO TXN ERR]: {e}")
    return out


def _get_buckets_for_user(user_key: str, db: Session) -> List[Dict[str, Any]]:
    ukey = normalize_user_key(user_key)
    if not ukey:
        return []
    docs: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                docs = list(mdb.wallet_buckets.find({"user_key": ukey}, {"_id": 0}))
        except Exception as e:
            print(f"[WALLET MONGO LIST BUCKETS ERR]: {e}")
    if not docs:
        rows = db.query(models.WalletRewardBucket).filter(models.WalletRewardBucket.user_key == ukey).all()
        docs = [_bucket_to_dict(r) for r in rows]

    # Sweep expired buckets cleanly
    now = _now_utc()
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    for b in docs:
        if b.get("status") == "active" and int(b.get("coins_remaining") or 0) > 0:
            exp_dt = _parse_iso(b.get("expires_at"))
            if exp_dt and exp_dt <= now:
                rem = int(b.get("coins_remaining") or 0)
                b["status"] = "expired"
                b["coins_remaining"] = 0
                _upsert_bucket(b, db)
                _record_txn({
                    "txn_id": f"WTX-EXP-{b['bucket_uid']}",
                    "user_key": ukey,
                    "txn_type": "EXPIRED",
                    "coins_delta": -rem,
                    "rupees_value": round(rem / cpr, 2),
                    "status": "completed",
                    "min_order_amount": float(b.get("min_order_amount") or 0.0),
                    "bucket_uid": b["bucket_uid"],
                    "note": f"Expired ({b.get('note') or b.get('bucket_type')})",
                }, db)
    return docs


def _get_txns_for_user(user_key: str, db: Session, limit: int = 35) -> List[Dict[str, Any]]:
    ukey = normalize_user_key(user_key)
    if not ukey:
        return []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                docs = list(mdb.wallet_transactions.find({"user_key": ukey}, {"_id": 0}).sort("created_at", -1).limit(limit))
                if docs:
                    return docs
        except Exception as e:
            print(f"[WALLET MONGO LIST TXNS ERR]: {e}")
    rows = (
        db.query(models.WalletTransaction)
        .filter(models.WalletTransaction.user_key == ukey)
        .order_by(models.WalletTransaction.id.desc())
        .limit(limit)
        .all()
    )
    return [_txn_to_dict(r) for r in rows]


# ==============================================================================
# EARN CALCULATION & CHECKOUT QUOTE ENGINE
# ==============================================================================
def estimate_order_earn_coins(
    items: List[Dict[str, Any]],
    discount_rupees: float,
    cfg: Dict[str, Any],
) -> int:
    if not cfg.get("is_enabled", True):
        return 0
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    ex_deals = bool(cfg.get("exclude_deal_items", True))
    ex_mandi = bool(cfg.get("exclude_mandi_earn", True))

    food_sum = 0.0
    kirana_sum = 0.0
    for it in (items or []):
        if not isinstance(it, dict):
            continue
        iid = str(it.get("id") or "")
        if iid == "kirana_parchi" or iid.startswith("kirana_parchi__"):
            continue
        if ex_deals and bool(it.get("is_deal_item")):
            continue
        if ex_mandi and _is_mandi_supplier_item(it):
            continue
        p = float(it.get("price") or 0.0)
        q = max(1, int(it.get("qty") or it.get("quantity") or 1))
        if p <= 0:
            continue
        line_amt = p * q
        if _is_food_item(it):
            food_sum += line_amt
        else:
            kirana_sum += line_amt

    eligible_sum = food_sum + kirana_sum
    if eligible_sum <= 0:
        return 0
    cash_ratio = max(0.0, (eligible_sum - max(0.0, discount_rupees)) / eligible_sum)

    food_rs = min(
        float(cfg.get("food_max_rupees_per_order") or 0.0),
        (food_sum * cash_ratio) * (float(cfg.get("food_cashback_percent") or 0.0) / 100.0),
    )
    kirana_rs = min(
        float(cfg.get("kirana_max_rupees_per_order") or 0.0),
        (kirana_sum * cash_ratio) * (float(cfg.get("kirana_cashback_percent") or 0.0) / 100.0),
    )
    total_rs = max(0.0, food_rs + kirana_rs)
    return int(round(total_rs * cpr))


def _bucket_sort_key(b: Dict[str, Any]) -> Tuple[int, str]:
    # Conditional promos -> regular -> loose_change last; soonest expiry first within group
    b_type = str(b.get("bucket_type") or "")
    has_cond = float(b.get("min_order_amount") or 0.0) > 0
    if b_type == "loose_change" and not has_cond:
        grp = 2
    elif has_cond:
        grp = 0
    else:
        grp = 1
    exp = str(b.get("expires_at") or "9999-12-31T23:59:59Z")
    return (grp, exp)


def compute_checkout_wallet_quote(
    user_key: str,
    subtotal: float,
    regular_subtotal: float,
    has_coupon: bool,
    use_wallet_coins: bool,
    items: Optional[List[Dict[str, Any]]],
    db: Session,
) -> Dict[str, Any]:
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    if not cfg.get("is_enabled", True):
        return {
            "is_enabled": False,
            "coins_per_rupee": cpr,
            "spendable_coins": 0,
            "spendable_rupees": 0.0,
            "unlocked_coins": 0,
            "unlocked_rupees": 0.0,
            "applied_coins": 0,
            "applied_rupees": 0.0,
            "locked_rewards": [],
            "estimated_earn_coins": 0,
            "estimated_earn_rupees": 0.0,
            "blocked_reason": "Dropzyy Coins Wallet is currently paused by Admin.",
            "plan": [],
        }

    eligible_sub = float(regular_subtotal if (cfg.get("exclude_deal_items", True) and regular_subtotal > 0) else subtotal)
    buckets = _get_buckets_for_user(user_key, db) if user_key else []
    active_buckets = [b for b in buckets if b.get("status") == "active" and int(b.get("coins_remaining") or 0) > 0]
    spendable_coins = sum(int(b.get("coins_remaining") or 0) for b in active_buckets)

    if has_coupon and not cfg.get("allow_stacking_with_coupon", False):
        est_earn = estimate_order_earn_coins(items or [], 0.0, cfg)
        return {
            "is_enabled": True,
            "coins_per_rupee": cpr,
            "spendable_coins": spendable_coins,
            "spendable_rupees": round(spendable_coins / cpr, 2),
            "unlocked_coins": 0,
            "unlocked_rupees": 0.0,
            "applied_coins": 0,
            "applied_rupees": 0.0,
            "locked_rewards": [],
            "estimated_earn_coins": est_earn,
            "estimated_earn_rupees": round(est_earn / cpr, 2),
            "blocked_reason": "Remove promo coupon first — Coins & Coupons cannot be combined.",
            "plan": [],
        }

    global_min = float(cfg.get("min_order_value_redeem") or 0.0)
    pct_cap_coins = int(math.floor(eligible_sub * (float(cfg.get("max_redeem_percent") or 0.0) / 100.0) * cpr))
    rs_cap_coins = int(round(float(cfg.get("max_redeem_rupees_per_order") or 0.0) * cpr))
    regular_cap_coins = max(0, min(pct_cap_coins, rs_cap_coins))
    hard_sub_coins = max(0, int(math.floor(eligible_sub * cpr)))

    conditional_unlocked: List[Dict[str, Any]] = []
    regular_unlocked: List[Dict[str, Any]] = []
    loose_unlocked: List[Dict[str, Any]] = []
    locked_rewards: List[Dict[str, Any]] = []

    for b in sorted(active_buckets, key=_bucket_sort_key):
        rem = int(b.get("coins_remaining") or 0)
        b_min = float(b.get("min_order_amount") or 0.0)
        b_type = str(b.get("bucket_type") or "")

        if b_min > 0:
            if eligible_sub >= b_min:
                conditional_unlocked.append(b)
            else:
                locked_rewards.append({
                    "bucket_uid": b["bucket_uid"],
                    "coins": rem,
                    "rupees": round(rem / cpr, 2),
                    "min_order_amount": b_min,
                    "shortfall": round(max(0.0, b_min - eligible_sub), 2),
                    "expires_at": b.get("expires_at"),
                    "note": b.get("note") or f"Bonus usable on ₹{int(b_min)}+ orders",
                })
        elif b_type == "loose_change":
            if eligible_sub > 0:
                loose_unlocked.append(b)
        else:
            if eligible_sub >= global_min and regular_cap_coins > 0:
                regular_unlocked.append(b)
            elif eligible_sub > 0 and eligible_sub < global_min:
                locked_rewards.append({
                    "bucket_uid": b["bucket_uid"],
                    "coins": rem,
                    "rupees": round(rem / cpr, 2),
                    "min_order_amount": global_min,
                    "shortfall": round(max(0.0, global_min - eligible_sub), 2),
                    "expires_at": b.get("expires_at"),
                    "note": f"Cashback usable on orders ₹{int(global_min)}+",
                })

    # Build optimal spend plan within safety caps
    plan: List[Dict[str, Any]] = []
    budget_left = hard_sub_coins
    reg_left = regular_cap_coins

    # 1. Explicit Admin conditional bonuses (e.g. ₹25 @ ₹500)
    for b in conditional_unlocked:
        if budget_left <= 0:
            break
        take = min(int(b["coins_remaining"]), budget_left)
        if take > 0:
            plan.append({"bucket_uid": b["bucket_uid"], "coins": take})
            budget_left -= take

    # 2. Regular cashback / promo coins subject to % and rupee cap
    for b in regular_unlocked:
        if budget_left <= 0 or reg_left <= 0:
            break
        take = min(int(b["coins_remaining"]), budget_left, reg_left)
        if take > 0:
            plan.append({"bucket_uid": b["bucket_uid"], "coins": take})
            budget_left -= take
            reg_left -= take

    # 3. Non-expiring loose change / refund credits
    for b in loose_unlocked:
        if budget_left <= 0:
            break
        take = min(int(b["coins_remaining"]), budget_left)
        if take > 0:
            plan.append({"bucket_uid": b["bucket_uid"], "coins": take})
            budget_left -= take

    unlocked_coins = sum(p["coins"] for p in plan)
    unlocked_rupees = round(unlocked_coins / cpr, 2)
    applied_coins = unlocked_coins if use_wallet_coins else 0
    applied_rupees = unlocked_rupees if use_wallet_coins else 0.0

    est_earn = estimate_order_earn_coins(items or [], applied_rupees, cfg)
    locked_rewards.sort(key=lambda r: (r["shortfall"], -r["coins"]))

    blocked_reason = ""
    if spendable_coins > 0 and unlocked_coins == 0 and locked_rewards:
        top_lock = locked_rewards[0]
        blocked_reason = f"Add ₹{int(math.ceil(top_lock['shortfall']))} more to unlock ₹{int(round(top_lock['rupees']))} ({top_lock['coins']} Coins)!"

    return {
        "is_enabled": True,
        "coins_per_rupee": cpr,
        "spendable_coins": spendable_coins,
        "spendable_rupees": round(spendable_coins / cpr, 2),
        "unlocked_coins": unlocked_coins,
        "unlocked_rupees": unlocked_rupees,
        "applied_coins": applied_coins,
        "applied_rupees": applied_rupees,
        "locked_rewards": locked_rewards,
        "estimated_earn_coins": est_earn,
        "estimated_earn_rupees": round(est_earn / cpr, 2),
        "blocked_reason": blocked_reason,
        "plan": plan if use_wallet_coins else [],
    }


def apply_checkout_wallet_deduction(
    user_key: str,
    order_id: str,
    quote: Dict[str, Any],
    db: Session,
) -> Tuple[int, float, List[Dict[str, Any]]]:
    plan = quote.get("plan") or []
    if not user_key or not plan:
        return 0, 0.0, []
    cpr = max(1, int(quote.get("coins_per_rupee") or 10))
    buckets_map = {b["bucket_uid"]: b for b in _get_buckets_for_user(user_key, db)}
    used_records: List[Dict[str, Any]] = []
    total_deducted = 0

    for step in plan:
        buid = step["bucket_uid"]
        take = int(step["coins"])
        b = buckets_map.get(buid)
        if not b or b.get("status") != "active":
            continue
        rem = int(b.get("coins_remaining") or 0)
        actual_take = min(take, rem)
        if actual_take <= 0:
            continue
        new_rem = rem - actual_take
        b["coins_remaining"] = new_rem
        if new_rem == 0:
            b["status"] = "exhausted"
        _upsert_bucket(b, db)
        total_deducted += actual_take
        used_records.append({"bucket_uid": buid, "coins": actual_take})

    rupees_off = round(total_deducted / cpr, 2)
    if total_deducted > 0:
        _record_txn({
            "txn_id": f"WTX-REDEEM-{order_id}",
            "user_key": user_key,
            "txn_type": "REDEEM_ORDER",
            "coins_delta": -total_deducted,
            "rupees_value": rupees_off,
            "status": "completed",
            "order_id": order_id,
            "note": f"Redeemed {total_deducted} Coins (-₹{rupees_off}) on COD Order #{order_id}",
            "actor": user_key,
        }, db)
    return total_deducted, rupees_off, used_records


def create_order_earn_rewards(
    order_id: str,
    user_key: Optional[str],
    items: List[Dict[str, Any]],
    total_discount_rupees: float,
    db: Session,
) -> int:
    ukey = normalize_user_key(user_key)
    if not ukey:
        return 0
    cfg = get_wallet_config(db)
    if not cfg.get("is_enabled", True):
        return 0
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    earn_coins = estimate_order_earn_coins(items, total_discount_rupees, cfg)

    # Optional 1st-order signup bonus on qualifying order
    eligible_sub = sum(
        float(it.get("price") or 0) * max(1, int(it.get("qty") or it.get("quantity") or 1))
        for it in (items or [])
        if not (cfg.get("exclude_deal_items", True) and it.get("is_deal_item"))
    )
    signup_coins = int(cfg.get("signup_bonus_coins") or 0)
    has_signup_already = any(
        b.get("bucket_type") == "signup_bonus" and b.get("status") in ("pending", "active", "exhausted")
        for b in _get_buckets_for_user(ukey, db)
    )
    add_signup = signup_coins if (signup_coins > 0 and not has_signup_already and eligible_sub >= float(cfg.get("min_order_value_redeem") or 0.0)) else 0

    is_pending = bool(cfg.get("credit_only_after_delivered", True))
    exp_days = max(1, int(cfg.get("coin_expiry_days") or 60))
    exp_iso = None if is_pending else _iso(_now_utc() + datetime.timedelta(days=exp_days))
    b_status = "pending" if is_pending else "active"
    txn_status = "pending" if is_pending else "completed"
    txn_type = "EARN_PENDING" if is_pending else "EARN_UNLOCKED"

    if earn_coins > 0:
        buid = f"WB-EARN-{order_id}"
        _upsert_bucket({
            "bucket_uid": buid,
            "user_key": ukey,
            "bucket_type": "earned",
            "coins_initial": earn_coins,
            "coins_remaining": earn_coins,
            "status": b_status,
            "min_order_amount": 0.0,
            "is_transferable": True,
            "expires_at": exp_iso,
            "source_order_id": order_id,
            "note": f"Order #{order_id} Cashback",
            "created_by": "system",
        }, db)
        _record_txn({
            "txn_id": f"WTX-EARNP-{order_id}",
            "user_key": ukey,
            "txn_type": txn_type,
            "coins_delta": earn_coins,
            "rupees_value": round(earn_coins / cpr, 2),
            "status": txn_status,
            "order_id": order_id,
            "bucket_uid": buid,
            "note": f"{'Pending cashback (unlocks on delivery)' if is_pending else 'Cashback earned'} on #{order_id}",
            "actor": "system",
        }, db)

    if add_signup > 0:
        s_buid = f"WB-SIGNUP-{order_id}"
        _upsert_bucket({
            "bucket_uid": s_buid,
            "user_key": ukey,
            "bucket_type": "signup_bonus",
            "coins_initial": add_signup,
            "coins_remaining": add_signup,
            "status": b_status,
            "min_order_amount": 0.0,
            "is_transferable": False,
            "expires_at": exp_iso,
            "source_order_id": order_id,
            "note": f"1st Order Welcome Bonus (#{order_id})",
            "created_by": "system",
        }, db)
        _record_txn({
            "txn_id": f"WTX-SIGNUP-{order_id}",
            "user_key": ukey,
            "txn_type": "SIGNUP_BONUS",
            "coins_delta": add_signup,
            "rupees_value": round(add_signup / cpr, 2),
            "status": txn_status,
            "order_id": order_id,
            "bucket_uid": s_buid,
            "note": f"1st Order Welcome Bonus ({'unlocks on delivery' if is_pending else 'unlocked'})",
            "actor": "system",
        }, db)

    return earn_coins + add_signup


def unlock_order_rewards_on_delivery(order_id: str, db: Session) -> Tuple[Optional[str], int]:
    """Activate all pending cashback/signup buckets when an order transitions to Delivered."""
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    exp_days = max(1, int(cfg.get("coin_expiry_days") or 60))
    exp_iso = _iso(_now_utc() + datetime.timedelta(days=exp_days))

    pending_buckets: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                pending_buckets = list(mdb.wallet_buckets.find({"source_order_id": str(order_id), "status": "pending"}, {"_id": 0}))
        except Exception:
            pass
    if not pending_buckets:
        rows = db.query(models.WalletRewardBucket).filter(
            models.WalletRewardBucket.source_order_id == str(order_id),
            models.WalletRewardBucket.status == "pending",
        ).all()
        pending_buckets = [_bucket_to_dict(r) for r in rows]

    unlocked_total = 0
    owner_key: Optional[str] = None
    for b in pending_buckets:
        owner_key = b["user_key"]
        coins = int(b.get("coins_remaining") or b.get("coins_initial") or 0)
        b["status"] = "active"
        b["coins_remaining"] = coins
        b["expires_at"] = exp_iso
        _upsert_bucket(b, db)
        unlocked_total += coins
        _record_txn({
            "txn_id": f"WTX-UNLOCK-{b['bucket_uid']}",
            "user_key": owner_key,
            "txn_type": "EARN_UNLOCKED",
            "coins_delta": coins,
            "rupees_value": round(coins / cpr, 2),
            "status": "completed",
            "order_id": str(order_id),
            "bucket_uid": b["bucket_uid"],
            "note": f"Unlocked {coins} Coins (₹{round(coins / cpr, 2)}) on Delivery of #{order_id}",
            "actor": "system",
        }, db)

    # Mark prior pending txns as completed/superseded visually by keeping ledger clean
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_transactions.update_many(
                    {"order_id": str(order_id), "status": "pending"},
                    {"$set": {"status": "superseded"}}
                )
        except Exception:
            pass
    db.query(models.WalletTransaction).filter(
        models.WalletTransaction.order_id == str(order_id),
        models.WalletTransaction.status == "pending",
    ).update({"status": "superseded"})
    db.commit()

    return owner_key, unlocked_total


def handle_order_cancellation_wallet(
    order_id: str,
    delivery_info: Optional[Dict[str, Any]],
    user_key: Optional[str],
    db: Session,
) -> Dict[str, Any]:
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    ukey = normalize_user_key(user_key)

    # 1. Void any pending earn buckets tied to this order
    pending_buckets: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                pending_buckets = list(mdb.wallet_buckets.find({"source_order_id": str(order_id), "status": "pending"}, {"_id": 0}))
        except Exception:
            pass
    if not pending_buckets:
        rows = db.query(models.WalletRewardBucket).filter(
            models.WalletRewardBucket.source_order_id == str(order_id),
            models.WalletRewardBucket.status == "pending",
        ).all()
        pending_buckets = [_bucket_to_dict(r) for r in rows]

    voided = 0
    for b in pending_buckets:
        ukey = ukey or b["user_key"]
        c = int(b.get("coins_remaining") or b.get("coins_initial") or 0)
        b["status"] = "cancelled"
        b["coins_remaining"] = 0
        _upsert_bucket(b, db)
        voided += c
        _record_txn({
            "txn_id": f"WTX-VOID-{b['bucket_uid']}",
            "user_key": b["user_key"],
            "txn_type": "CANCEL_VOID",
            "coins_delta": 0,
            "rupees_value": round(c / cpr, 2),
            "status": "void",
            "order_id": str(order_id),
            "bucket_uid": b["bucket_uid"],
            "note": f"Cancelled order #{order_id} — pending {c} Coins voided",
            "actor": "system",
        }, db)

    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                mdb.wallet_transactions.update_many(
                    {"order_id": str(order_id), "status": "pending"},
                    {"$set": {"status": "void"}}
                )
        except Exception:
            pass
    db.query(models.WalletTransaction).filter(
        models.WalletTransaction.order_id == str(order_id),
        models.WalletTransaction.status == "pending",
    ).update({"status": "void"})
    db.commit()

    # 2. Refund redeemed coins back to exact original buckets (if auto_refund_on_cancel)
    refunded_coins = 0
    used_list = (delivery_info or {}).get("wallet_used_buckets") or []
    refund_txn_id = f"WTX-REFUND-{order_id}"
    already_refunded = db.query(models.WalletTransaction).filter(models.WalletTransaction.txn_id == refund_txn_id).first()
    if cfg.get("auto_refund_on_cancel", True) and used_list and ukey and not already_refunded:
        buckets_map = {b["bucket_uid"]: b for b in _get_buckets_for_user(ukey, db)}
        for rec in used_list:
            buid = rec.get("bucket_uid")
            add_c = int(rec.get("coins") or 0)
            if add_c <= 0 or buid not in buckets_map:
                continue
            b = buckets_map[buid]
            b["coins_remaining"] = int(b.get("coins_remaining") or 0) + add_c
            b["status"] = "active"
            _upsert_bucket(b, db)
            refunded_coins += add_c
        if refunded_coins > 0:
            _record_txn({
                "txn_id": refund_txn_id,
                "user_key": ukey,
                "txn_type": "CANCEL_REFUND",
                "coins_delta": refunded_coins,
                "rupees_value": round(refunded_coins / cpr, 2),
                "status": "completed",
                "order_id": str(order_id),
                "note": f"Auto-refunded {refunded_coins} spent Coins from cancelled Order #{order_id}",
                "actor": "system",
            }, db)

    return {"voided_pending_coins": voided, "refunded_coins": refunded_coins}


# ==============================================================================
# WALLET SUMMARY, P2P FRIEND TRANSFER & ADMIN ACTIONS
# ==============================================================================
def get_all_users_wallet_balances_map(db: Session) -> Dict[str, Dict[str, int]]:
    """Fast single-query batch aggregation of spendable & pending coins per user_key."""
    now = _now_utc()
    docs: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                docs = list(mdb.wallet_buckets.find(
                    {"status": {"$in": ["active", "pending"]}},
                    {"_id": 0, "user_key": 1, "status": 1, "coins_remaining": 1, "expires_at": 1},
                ))
        except Exception as e:
            print(f"[WALLET BATCH BAL MONGO ERR]: {e}")
    if not docs:
        rows = db.query(models.WalletRewardBucket).filter(
            models.WalletRewardBucket.status.in_(["active", "pending"])
        ).all()
        docs = [{
            "user_key": r.user_key,
            "status": r.status,
            "coins_remaining": r.coins_remaining,
            "expires_at": r.expires_at,
        } for r in rows]

    out: Dict[str, Dict[str, int]] = {}
    for b in docs:
        uk = normalize_user_key(b.get("user_key"))
        rem = int(b.get("coins_remaining") or 0)
        if not uk or rem <= 0:
            continue
        st = b.get("status")
        if st == "active":
            exp_dt = _parse_iso(b.get("expires_at"))
            if exp_dt and exp_dt <= now:
                continue
            entry = out.setdefault(uk, {"spendable_coins": 0, "pending_coins": 0})
            entry["spendable_coins"] += rem
        elif st == "pending":
            entry = out.setdefault(uk, {"spendable_coins": 0, "pending_coins": 0})
            entry["pending_coins"] += rem
    return out


def get_user_wallet_summary(user_key: str, db: Session) -> Dict[str, Any]:
    ukey = normalize_user_key(user_key)
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    buckets = _get_buckets_for_user(ukey, db)

    active = [b for b in buckets if b.get("status") == "active" and int(b.get("coins_remaining") or 0) > 0]
    pending = [b for b in buckets if b.get("status") == "pending" and int(b.get("coins_remaining") or 0) > 0]

    spendable_coins = sum(int(b.get("coins_remaining") or 0) for b in active)
    pending_coins = sum(int(b.get("coins_remaining") or 0) for b in pending)
    transferable_coins = sum(int(b.get("coins_remaining") or 0) for b in active if b.get("is_transferable"))
    conditional_coins = sum(int(b.get("coins_remaining") or 0) for b in active if float(b.get("min_order_amount") or 0) > 0)

    txns = _get_txns_for_user(ukey, db, limit=35)

    return {
        "user_key": ukey,
        "coins_per_rupee": cpr,
        "spendable_coins": spendable_coins,
        "spendable_rupees": round(spendable_coins / cpr, 2),
        "pending_coins": pending_coins,
        "pending_rupees": round(pending_coins / cpr, 2),
        "transferable_coins": transferable_coins,
        "transferable_rupees": round(transferable_coins / cpr, 2),
        "conditional_coins": conditional_coins,
        "conditional_rupees": round(conditional_coins / cpr, 2),
        "active_buckets": sorted(active, key=_bucket_sort_key),
        "pending_buckets": pending,
        "transactions": txns,
        "config": cfg,
    }


def resolve_user_by_identifier(identifier: str, db: Session) -> Optional[Dict[str, Any]]:
    """Lookup customer/user strictly from live DB (MongoDB + SQLite) by username or 10-digit phone."""
    import re
    clean = str(identifier or "").strip()
    if not clean:
        return None
    if clean.startswith("@"):
        clean = clean[1:].strip()
    clean_low = clean.lower()
    digits = re.sub(r"\D", "", clean)
    phone10 = digits[-10:] if len(digits) >= 10 else ""

    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                or_q: List[Dict[str, Any]] = [
                    {"username": {"$regex": f"^{re.escape(clean)}$", "$options": "i"}},
                ]
                if phone10:
                    or_q.append({"phone": {"$regex": f"{re.escape(phone10)}$"}})
                mu = mdb.users.find_one({"$or": or_q}, {"_id": 0, "password_hash": 0, "password": 0})
                if mu and mu.get("username"):
                    return {
                        "username": str(mu["username"]).strip(),
                        "full_name": str(mu.get("full_name") or mu["username"]).strip(),
                        "phone": str(mu.get("phone") or ""),
                        "role": str(mu.get("role") or "customer").lower(),
                    }
        except Exception as e:
            print(f"[WALLET USER LOOKUP MONGO ERR]: {e}")

    u = db.query(models.User).filter(models.User.username.ilike(clean_low)).first()
    if not u and phone10:
        for cand in db.query(models.User).filter(models.User.phone.isnot(None)).all():
            c_digits = re.sub(r"\D", "", str(cand.phone or ""))
            if len(c_digits) >= 10 and c_digits[-10:] == phone10:
                u = cand
                break
    if u:
        return {
            "username": u.username,
            "full_name": u.full_name or u.username,
            "phone": u.phone or "",
            "role": (u.role or "customer").lower(),
        }
    return None


def mask_user_display(u: Dict[str, Any]) -> Dict[str, Any]:
    parts = [p for p in str(u.get("full_name") or u.get("username") or "User").split() if p]
    masked_parts = []
    for p in parts[:3]:
        masked_parts.append(p[:2] + "*" * max(2, len(p) - 2) if len(p) > 2 else p[0] + "*")
    uname = str(u.get("username") or "")
    u_mask = uname[:3] + "***" if len(uname) > 3 else uname + "**"
    return {"found": True, "masked_name": " ".join(masked_parts), "username_hint": f"@{u_mask}"}


def transfer_coins_p2p(
    sender_key: str,
    recipient_identifier: str,
    coins: int,
    note: str,
    db: Session,
) -> Dict[str, Any]:
    skey = normalize_user_key(sender_key)
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    if not cfg.get("is_enabled", True):
        return {"ok": False, "status": 400, "detail": "Dropzyy Coins Wallet is currently disabled."}
    if not cfg.get("allow_p2p_transfer", False):
        return {"ok": False, "status": 403, "detail": "Customer-to-customer coin transfers are currently turned OFF by Admin."}

    min_c = max(1, int(cfg.get("p2p_min_transfer_coins") or 50))
    daily_cap = max(1, int(cfg.get("p2p_daily_limit_coins") or 200))
    if coins < min_c:
        return {"ok": False, "status": 400, "detail": f"Minimum transfer amount is {min_c} Coins (₹{round(min_c / cpr, 2)})."}

    recip = resolve_user_by_identifier(recipient_identifier, db)
    if not recip:
        return {"ok": False, "status": 404, "detail": "Recipient customer account not found. Check mobile number or @username."}
    rkey = normalize_user_key(recip["username"])
    if rkey == skey:
        return {"ok": False, "status": 400, "detail": "You cannot transfer coins to your own account."}

    # Require >= 1 Delivered order if configured
    if cfg.get("p2p_require_delivered_order", True):
        has_delivered = False
        if mongo_db.is_mongo_active():
            try:
                mdb = mongo_db.get_mongo_db()
                if mdb is not None:
                    has_delivered = mdb.orders.find_one({
                        "status": {"$regex": "^delivered$", "$options": "i"},
                        "$or": [{"user_id": {"$regex": f"^{skey}$", "$options": "i"}}, {"userId": {"$regex": f"^{skey}$", "$options": "i"}}],
                    }) is not None
            except Exception:
                pass
        if not has_delivered:
            for o in db.query(models.Order).filter(models.Order.status.ilike("delivered")).all():
                if normalize_user_key(o.user_id) == skey:
                    has_delivered = True
                    break
        if not has_delivered:
            return {"ok": False, "status": 403, "detail": "Coin transfers unlock after your first Delivered order."}

    # Check today's P2P daily limit
    today_prefix = _now_utc().strftime("%Y-%m-%d")
    txns = _get_txns_for_user(skey, db, limit=100)
    sent_today = sum(
        abs(int(t.get("coins_delta") or 0))
        for t in txns
        if t.get("txn_type") == "TRANSFER_OUT" and str(t.get("created_at") or "").startswith(today_prefix)
    )
    if sent_today + coins > daily_cap:
        return {"ok": False, "status": 400, "detail": f"Daily coin transfer limit is {daily_cap} Coins (used today: {sent_today} Coins)."}

    # Consume ONLY transferable active buckets
    buckets = _get_buckets_for_user(skey, db)
    transferable = sorted(
        [b for b in buckets if b.get("status") == "active" and int(b.get("coins_remaining") or 0) > 0 and b.get("is_transferable")],
        key=lambda x: str(x.get("expires_at") or "9999-12-31T23:59:59Z"),
    )
    avail = sum(int(b.get("coins_remaining") or 0) for b in transferable)
    if avail < coins:
        return {"ok": False, "status": 400, "detail": f"You have {avail} transferable Coins (promotional/conditional bonus coins cannot be transferred)."}

    left = coins
    exp_candidates: List[str] = []
    for b in transferable:
        if left <= 0:
            break
        rem = int(b["coins_remaining"])
        take = min(left, rem)
        b["coins_remaining"] = rem - take
        if b["coins_remaining"] == 0:
            b["status"] = "exhausted"
        _upsert_bucket(b, db)
        if b.get("expires_at"):
            exp_candidates.append(str(b["expires_at"]))
        left -= take

    # Preserve earliest expiry (anti-reset guard) and mark non-transferable on receiver to stop loop bouncing
    carried_exp = min(exp_candidates) if exp_candidates else _iso(_now_utc() + datetime.timedelta(days=int(cfg.get("coin_expiry_days") or 60)))
    rx_buid = f"WB-P2P-{uuid.uuid4().hex[:10].upper()}"
    clean_note = str(note or "").strip()[:160]

    _upsert_bucket({
        "bucket_uid": rx_buid,
        "user_key": rkey,
        "bucket_type": "transfer_in",
        "coins_initial": coins,
        "coins_remaining": coins,
        "status": "active",
        "min_order_amount": 0.0,
        "is_transferable": False,
        "expires_at": carried_exp,
        "note": clean_note or f"Received {coins} Coins from @{skey}",
        "created_by": skey,
    }, db)

    rs_val = round(coins / cpr, 2)
    tx_ref = uuid.uuid4().hex[:8].upper()
    _record_txn({
        "txn_id": f"WTX-POUT-{tx_ref}",
        "user_key": skey,
        "txn_type": "TRANSFER_OUT",
        "coins_delta": -coins,
        "rupees_value": rs_val,
        "status": "completed",
        "peer_user_key": rkey,
        "note": clean_note or f"Sent {coins} Coins (₹{rs_val}) to @{rkey}",
        "actor": skey,
    }, db)
    _record_txn({
        "txn_id": f"WTX-PIN-{tx_ref}",
        "user_key": rkey,
        "txn_type": "TRANSFER_IN",
        "coins_delta": coins,
        "rupees_value": rs_val,
        "status": "completed",
        "peer_user_key": skey,
        "bucket_uid": rx_buid,
        "note": clean_note or f"Received {coins} Coins (₹{rs_val}) from @{skey}",
        "actor": skey,
    }, db)

    return {
        "ok": True,
        "recipient_key": rkey,
        "recipient_name": recip["full_name"],
        "coins": coins,
        "rupees": rs_val,
        "sender_summary": get_user_wallet_summary(skey, db),
    }


def admin_adjust_or_send_coins(
    target_keys: List[str],
    coins: int,
    action_type: str,
    min_order_amount: float,
    expiry_days: Optional[int],
    reason: str,
    admin_actor: str,
    db: Session,
) -> Dict[str, Any]:
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    rs_val = round(coins / cpr, 2)
    clean_reason = str(reason or "").strip()[:240]
    a_type = str(action_type or "promo").strip().lower()
    updated_users: List[str] = []

    for raw_k in target_keys:
        ukey = normalize_user_key(raw_k)
        if not ukey:
            continue
        if a_type == "debit":
            buckets = sorted(
                [b for b in _get_buckets_for_user(ukey, db) if b.get("status") == "active" and int(b.get("coins_remaining") or 0) > 0],
                key=_bucket_sort_key,
            )
            left = coins
            deducted = 0
            for b in buckets:
                if left <= 0:
                    break
                rem = int(b["coins_remaining"])
                take = min(left, rem)
                b["coins_remaining"] = rem - take
                if b["coins_remaining"] == 0:
                    b["status"] = "exhausted"
                _upsert_bucket(b, db)
                deducted += take
                left -= take
            if deducted > 0:
                _record_txn({
                    "txn_id": f"WTX-ADEB-{uuid.uuid4().hex[:8].upper()}",
                    "user_key": ukey,
                    "txn_type": "ADMIN_DEBIT",
                    "coins_delta": -deducted,
                    "rupees_value": round(deducted / cpr, 2),
                    "status": "completed",
                    "note": clean_reason or f"Admin deducted {deducted} Coins",
                    "actor": admin_actor,
                }, db)
                updated_users.append(ukey)
            continue

        is_loose = a_type == "loose_change"
        eff_min = 0.0 if is_loose else max(0.0, float(min_order_amount or 0.0))
        eff_exp_days = None if is_loose else max(1, int(expiry_days or cfg.get("coin_expiry_days") or 60))
        exp_iso = None if eff_exp_days is None else _iso(_now_utc() + datetime.timedelta(days=eff_exp_days))
        buid = f"WB-ADM-{uuid.uuid4().hex[:10].upper()}"
        default_note = (
            f"COD Loose-Change Credit (+₹{rs_val})" if is_loose
            else (f"Admin Conditional Bonus (Min Order ₹{int(eff_min)})" if eff_min > 0 else "Admin Bonus Coins")
        )

        _upsert_bucket({
            "bucket_uid": buid,
            "user_key": ukey,
            "bucket_type": "loose_change" if is_loose else "promo",
            "coins_initial": coins,
            "coins_remaining": coins,
            "status": "active",
            "min_order_amount": eff_min,
            "is_transferable": bool(is_loose),
            "expires_at": exp_iso,
            "note": clean_reason or default_note,
            "created_by": admin_actor,
        }, db)
        _record_txn({
            "txn_id": f"WTX-ACRD-{uuid.uuid4().hex[:8].upper()}",
            "user_key": ukey,
            "txn_type": "LOOSE_CHANGE" if is_loose else "ADMIN_CREDIT",
            "coins_delta": coins,
            "rupees_value": rs_val,
            "status": "completed",
            "min_order_amount": eff_min,
            "bucket_uid": buid,
            "note": clean_reason or default_note,
            "actor": admin_actor,
        }, db)
        updated_users.append(ukey)

    return {"updated_count": len(updated_users), "updated_users": updated_users, "coins": coins, "rupees": rs_val}


def get_admin_wallet_overview(db: Session) -> Dict[str, Any]:
    cfg = get_wallet_config(db)
    cpr = max(1, int(cfg.get("coins_per_rupee") or 10))
    now = _now_utc()

    all_buckets: List[Dict[str, Any]] = []
    all_txns: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        try:
            mdb = mongo_db.get_mongo_db()
            if mdb is not None:
                all_buckets = list(mdb.wallet_buckets.find({}, {"_id": 0}))
                all_txns = list(mdb.wallet_transactions.find({}, {"_id": 0}).sort("created_at", -1).limit(50))
        except Exception:
            pass
    if not all_buckets:
        all_buckets = [_bucket_to_dict(r) for r in db.query(models.WalletRewardBucket).all()]
    if not all_txns:
        rows = db.query(models.WalletTransaction).order_by(models.WalletTransaction.id.desc()).limit(50).all()
        all_txns = [_txn_to_dict(r) for r in rows]

    active_coins = 0
    pending_coins = 0
    loose_coins = 0
    holders = set()
    for b in all_buckets:
        st = b.get("status")
        rem = int(b.get("coins_remaining") or 0)
        if rem <= 0:
            continue
        if st == "active":
            exp_dt = _parse_iso(b.get("expires_at"))
            if exp_dt and exp_dt <= now:
                continue
            active_coins += rem
            holders.add(b.get("user_key"))
            if b.get("bucket_type") == "loose_change":
                loose_coins += rem
        elif st == "pending":
            pending_coins += rem

    month_prefix = now.strftime("%Y-%m")
    redeemed_month = sum(
        abs(int(t.get("coins_delta") or 0))
        for t in all_txns
        if t.get("txn_type") == "REDEEM_ORDER" and str(t.get("created_at") or "").startswith(month_prefix)
    )

    return {
        "config": cfg,
        "stats": {
            "active_spendable_coins": active_coins,
            "active_spendable_rupees": round(active_coins / cpr, 2),
            "pending_coins": pending_coins,
            "pending_rupees": round(pending_coins / cpr, 2),
            "loose_change_coins": loose_coins,
            "loose_change_rupees": round(loose_coins / cpr, 2),
            "redeemed_month_coins": redeemed_month,
            "redeemed_month_rupees": round(redeemed_month / cpr, 2),
            "holders_count": len(holders),
        },
        "recent_transactions": all_txns[:40],
    }
