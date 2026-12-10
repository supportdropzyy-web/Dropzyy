"""
Dropzyy Local Shopkeeper Partner Referral, Offer & Wallet Engine
Dual-persisted across SQLite and MongoDB Atlas.
Supports offline/local shopkeepers (no Dropzyy store registration needed),
customizable Flat Rs / % / None discounts with live Offer ON/OFF toggle,
and automatic milestone Wallet credits on verified Delivered customer orders.
"""
import datetime
import json
import re
import time
import uuid
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException
from sqlalchemy.orm import Session

import models
import mongo_db


def _now_iso() -> str:
    return datetime.datetime.utcnow().strftime("%Y-%m-%dT%H:%M:%SZ")


def normalize_code(raw: Any) -> str:
    return re.sub(r"[^A-Z0-9_-]", "", str(raw or "").strip().upper())


def normalize_phone_10(raw: Any) -> str:
    digits = re.sub(r"\D", "", str(raw or ""))
    return digits[-10:] if len(digits) >= 10 else digits


def build_customer_key(phone: Any, user_id: Any) -> str:
    p10 = normalize_phone_10(phone)
    if len(p10) == 10:
        return f"phone:{p10}"
    uid = str(user_id or "").strip().lower()
    if uid:
        return f"user:{uid}"
    return f"guest:{uuid.uuid4().hex[:10]}"


def compute_coupon_discount_amount(coupon: Dict[str, Any], coupon_base: float) -> float:
    """Compute server-authoritative discount respecting Offer ON/OFF and none/flat/percent rules."""
    if not coupon or coupon_base <= 0:
        return 0.0
    if bool(coupon.get("is_partner_code")) and not bool(coupon.get("offer_enabled", True)):
        return 0.0
    d_type = str(coupon.get("discount_type") or "flat").strip().lower()
    d_val = float(coupon.get("discount_value") or 0.0)
    if d_type == "none" or d_val <= 0:
        return 0.0
    if d_type == "flat":
        return float(max(0.0, min(coupon_base, round(d_val))))
    raw_pct = float(round(coupon_base * (d_val / 100.0)))
    max_cap = float(coupon.get("max_discount") or 0.0)
    if max_cap > 0:
        raw_pct = min(raw_pct, float(round(max_cap)))
    return float(max(0.0, min(coupon_base, raw_pct)))


def build_partner_description(data: Dict[str, Any]) -> str:
    shop = str(data.get("partner_shop_name") or "").strip()
    d_type = str(data.get("discount_type") or "none").strip().lower()
    d_val = float(data.get("discount_value") or 0.0)
    max_disc = float(data.get("max_discount") or 0.0)
    min_ord = float(data.get("min_order") or 0.0)
    offer_on = bool(data.get("offer_enabled", True))
    if not offer_on or d_type == "none" or d_val <= 0:
        disc_txt = "Partner Referral (Tracking Only)"
    elif d_type == "flat":
        amt_s = int(d_val) if d_val.is_integer() else round(d_val, 2)
        disc_txt = f"Flat ₹{amt_s} OFF"
    else:
        pct_s = int(d_val) if d_val.is_integer() else round(d_val, 2)
        disc_txt = f"{pct_s}% OFF"
        if max_disc > 0:
            cap_s = int(max_disc) if max_disc.is_integer() else round(max_disc, 2)
            disc_txt += f" (up to ₹{cap_s})"
    if min_ord > 0 and offer_on and d_type != "none" and d_val > 0:
        disc_txt += f" above ₹{int(min_ord)}"
    return f"{disc_txt} • {shop}" if shop else disc_txt


def _coupon_row_to_dict(c: models.Coupon) -> Dict[str, Any]:
    used_l = []
    if getattr(c, "used_by", None):
        try:
            used_l = json.loads(c.used_by)
        except Exception:
            used_l = []
    return {
        "id": str(c.id),
        "code": str(c.code or "").upper(),
        "discount_type": str(getattr(c, "discount_type", "percent") or "percent").lower(),
        "discount_value": float(getattr(c, "discount_value", c.discount_percent) or 0.0),
        "discount_percent": float(c.discount_percent or 0.0),
        "max_discount": float(getattr(c, "max_discount", 0.0) or 0.0),
        "min_order": float(c.min_order or 0.0),
        "usage_limit": str(getattr(c, "usage_limit", "unlimited") or "unlimited"),
        "used_by": used_l,
        "target": str(getattr(c, "target", "everyone") or "everyone"),
        "target_user": str(getattr(c, "target_user", "") or ""),
        "description": str(c.description or ""),
        "is_active": bool(c.is_active),
        "is_partner_code": bool(getattr(c, "is_partner_code", False)),
        "partner_name": str(getattr(c, "partner_name", "") or ""),
        "partner_shop_name": str(getattr(c, "partner_shop_name", "") or ""),
        "partner_phone": str(getattr(c, "partner_phone", "") or ""),
        "partner_city": str(getattr(c, "partner_city", "") or ""),
        "partner_upi": str(getattr(c, "partner_upi", "") or ""),
        "offer_enabled": bool(getattr(c, "offer_enabled", True)),
        "milestone_target": max(1, int(getattr(c, "milestone_target", 20) or 20)),
        "milestone_reward_rupees": float(getattr(c, "milestone_reward_rupees", 500.0) or 500.0),
        "repeat_milestone": bool(getattr(c, "repeat_milestone", True)),
    }


def get_coupon_by_code(code: str, db: Session, active_only: bool = True) -> Optional[Dict[str, Any]]:
    clean = normalize_code(code)
    if not clean:
        return None
    if mongo_db.is_mongo_active():
        for mc in (mongo_db.mongo_get_all_coupons() or []):
            if normalize_code(mc.get("code")) == clean:
                if active_only and mc.get("is_active") is False:
                    return None
                return mc
    q = db.query(models.Coupon).filter(models.Coupon.code == clean)
    if active_only:
        q = q.filter(models.Coupon.is_active == True)
    row = q.first()
    return _coupon_row_to_dict(row) if row else None


def get_all_partner_codes_raw(db: Session) -> List[Dict[str, Any]]:
    by_code: Dict[str, Dict[str, Any]] = {}
    for row in db.query(models.Coupon).filter(models.Coupon.is_partner_code == True).all():
        d = _coupon_row_to_dict(row)
        by_code[d["code"]] = d
    if mongo_db.is_mongo_active():
        for mc in (mongo_db.mongo_get_all_coupons() or []):
            if mc.get("is_partner_code"):
                c = normalize_code(mc.get("code"))
                if c:
                    by_code[c] = mc
    return sorted(by_code.values(), key=lambda x: str(x.get("code") or ""))


def _upsert_coupon_dual(doc: Dict[str, Any], db: Session) -> Dict[str, Any]:
    clean_code = normalize_code(doc.get("code"))
    d_type = str(doc.get("discount_type") or "flat").strip().lower()
    if d_type not in ("none", "flat", "percent"):
        d_type = "flat"
    d_val = max(0.0, float(doc.get("discount_value") or 0.0))
    if d_type == "percent":
        d_val = min(100.0, d_val)
    d_pct = float(d_val if d_type == "percent" else 0.0)
    desc = build_partner_description(doc)

    row = db.query(models.Coupon).filter(models.Coupon.code == clean_code).first()
    if not row:
        row = models.Coupon(code=clean_code, used_by="[]")
        db.add(row)
    row.discount_type = d_type
    row.discount_value = d_val
    row.discount_percent = d_pct
    row.max_discount = max(0.0, float(doc.get("max_discount") or 0.0))
    row.min_order = max(0.0, float(doc.get("min_order") or 0.0))
    row.usage_limit = str(doc.get("usage_limit") or "once_per_user")
    row.target = "everyone"
    row.target_user = ""
    row.description = desc
    row.is_active = bool(doc.get("is_active", True))
    row.is_partner_code = True
    row.partner_name = str(doc.get("partner_name") or "").strip()
    row.partner_shop_name = str(doc.get("partner_shop_name") or "").strip()
    row.partner_phone = normalize_phone_10(doc.get("partner_phone"))
    row.partner_city = str(doc.get("partner_city") or "").strip()
    row.partner_upi = str(doc.get("partner_upi") or "").strip()
    row.offer_enabled = bool(doc.get("offer_enabled", True))
    row.milestone_target = max(1, int(doc.get("milestone_target") or 20))
    row.milestone_reward_rupees = max(1.0, float(doc.get("milestone_reward_rupees") or 500.0))
    row.repeat_milestone = bool(doc.get("repeat_milestone", True))
    db.commit()
    db.refresh(row)

    out_doc = _coupon_row_to_dict(row)
    if doc.get("id"):
        out_doc["id"] = str(doc["id"])
    if mongo_db.is_mongo_active():
        mongo_payload = {**out_doc, "discount": d_val}
        mongo_db.mongo_save_coupon(mongo_payload)
    return out_doc


# ==============================================================================
# REFERRAL CLAIMS & PARTNER WALLET LEDGER (SQLite + MongoDB)
# ==============================================================================
def _get_claims_for_code(partner_code: str, db: Session) -> List[Dict[str, Any]]:
    clean = normalize_code(partner_code)
    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            docs = list(mdb.partner_referral_claims.find({"partner_code": clean}).sort("created_at", -1))
            for d in docs:
                d["_id"] = str(d["_id"])
            return docs
    rows = (
        db.query(models.PartnerReferralClaim)
        .filter(models.PartnerReferralClaim.partner_code == clean)
        .order_by(models.PartnerReferralClaim.id.desc())
        .all()
    )
    return [
        {
            "claim_uid": r.claim_uid,
            "partner_code": r.partner_code,
            "customer_key": r.customer_key,
            "customer_phone": r.customer_phone,
            "customer_name": r.customer_name,
            "order_id": r.order_id,
            "status": r.status,
            "created_at": r.created_at,
            "qualified_at": r.qualified_at,
        }
        for r in rows
    ]


def _upsert_claim(claim_doc: Dict[str, Any], db: Session) -> None:
    uid = claim_doc["claim_uid"]
    row = db.query(models.PartnerReferralClaim).filter(models.PartnerReferralClaim.claim_uid == uid).first()
    if not row:
        row = models.PartnerReferralClaim(
            claim_uid=uid,
            partner_code=claim_doc["partner_code"],
            customer_key=claim_doc["customer_key"],
            customer_phone=claim_doc.get("customer_phone", ""),
            customer_name=claim_doc.get("customer_name", ""),
            order_id=claim_doc["order_id"],
            status=claim_doc.get("status", "pending"),
            created_at=claim_doc.get("created_at") or _now_iso(),
            qualified_at=claim_doc.get("qualified_at"),
        )
        db.add(row)
    else:
        row.status = claim_doc.get("status", row.status)
        row.qualified_at = claim_doc.get("qualified_at", row.qualified_at)
    db.commit()

    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            save_doc = {k: v for k, v in claim_doc.items() if k != "_id"}
            mdb.partner_referral_claims.update_one({"claim_uid": uid}, {"$set": save_doc}, upsert=True)


def _get_ledger_for_code(partner_code: str, db: Session) -> List[Dict[str, Any]]:
    clean = normalize_code(partner_code)
    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            docs = list(mdb.partner_wallet_ledger.find({"partner_code": clean}).sort("created_at", -1))
            for d in docs:
                d["_id"] = str(d["_id"])
            return docs
    rows = (
        db.query(models.PartnerWalletLedger)
        .filter(models.PartnerWalletLedger.partner_code == clean)
        .order_by(models.PartnerWalletLedger.id.desc())
        .all()
    )
    return [
        {
            "txn_id": r.txn_id,
            "partner_code": r.partner_code,
            "partner_phone": r.partner_phone,
            "txn_type": r.txn_type,
            "amount_rupees": float(r.amount_rupees or 0.0),
            "milestone_number": int(r.milestone_number or 0),
            "verified_count_at_txn": int(r.verified_count_at_txn or 0),
            "note": r.note,
            "actor": r.actor,
            "created_at": r.created_at,
        }
        for r in rows
    ]


def _insert_ledger_txn(txn_doc: Dict[str, Any], db: Session) -> None:
    tid = txn_doc["txn_id"]
    exists = db.query(models.PartnerWalletLedger).filter(models.PartnerWalletLedger.txn_id == tid).first()
    if not exists:
        row = models.PartnerWalletLedger(
            txn_id=tid,
            partner_code=txn_doc["partner_code"],
            partner_phone=txn_doc.get("partner_phone", ""),
            txn_type=txn_doc["txn_type"],
            amount_rupees=float(txn_doc["amount_rupees"]),
            milestone_number=int(txn_doc.get("milestone_number") or 0),
            verified_count_at_txn=int(txn_doc.get("verified_count_at_txn") or 0),
            note=txn_doc.get("note", ""),
            actor=txn_doc.get("actor", "system"),
            created_at=txn_doc.get("created_at") or _now_iso(),
        )
        db.add(row)
        db.commit()

    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            save_doc = {k: v for k, v in txn_doc.items() if k != "_id"}
            mdb.partner_wallet_ledger.update_one({"txn_id": tid}, {"$set": save_doc}, upsert=True)


def record_referral_claim_on_order(
    partner_code: str,
    order_id: str,
    customer_phone: str,
    customer_name: str,
    user_id: Optional[str],
    db: Session,
) -> Optional[Dict[str, Any]]:
    """Create a pending claim if this unique customer has not already claimed or queued this code."""
    clean_code = normalize_code(partner_code)
    if not clean_code or not order_id:
        return None
    coupon = get_coupon_by_code(clean_code, db, active_only=True)
    if not coupon or not coupon.get("is_partner_code"):
        return None

    cust_key = build_customer_key(customer_phone, user_id)
    p10 = normalize_phone_10(customer_phone)
    claims = _get_claims_for_code(clean_code, db)

    # Deduplicate by unique customer_key or order_id
    for cl in claims:
        st = str(cl.get("status") or "").lower()
        if st in ("qualified", "pending") and cl.get("customer_key") == cust_key:
            return None
        if st in ("qualified", "pending") and p10 and cl.get("customer_phone") == p10:
            return None
        if str(cl.get("order_id") or "") == str(order_id):
            return None

    claim_doc = {
        "claim_uid": f"PRC-{clean_code}-{uuid.uuid4().hex[:10].upper()}",
        "partner_code": clean_code,
        "customer_key": cust_key,
        "customer_phone": p10,
        "customer_name": str(customer_name or "").strip()[:80],
        "order_id": str(order_id),
        "status": "pending",
        "created_at": _now_iso(),
        "qualified_at": None,
    }
    _upsert_claim(claim_doc, db)
    return claim_doc


def _award_milestones_if_reached(coupon: Dict[str, Any], verified_count: int, db: Session) -> List[Dict[str, Any]]:
    clean_code = normalize_code(coupon.get("code"))
    target = max(1, int(coupon.get("milestone_target") or 20))
    reward_rs = max(1.0, float(coupon.get("milestone_reward_rupees") or 500.0))
    repeat = bool(coupon.get("repeat_milestone", True))

    if verified_count < target:
        return []

    earned_count = (verified_count // target) if repeat else 1
    existing_txns = _get_ledger_for_code(clean_code, db)
    awarded_nums = {
        int(t.get("milestone_number") or 0)
        for t in existing_txns
        if str(t.get("txn_type") or "") == "MILESTONE_CREDIT"
    }

    newly_awarded: List[Dict[str, Any]] = []
    for m_num in range(1, earned_count + 1):
        if m_num in awarded_nums:
            continue
        threshold_cnt = m_num * target
        txn = {
            "txn_id": f"PWT-{clean_code}-M{m_num}-{uuid.uuid4().hex[:6].upper()}",
            "partner_code": clean_code,
            "partner_phone": normalize_phone_10(coupon.get("partner_phone")),
            "txn_type": "MILESTONE_CREDIT",
            "amount_rupees": float(round(reward_rs, 2)),
            "milestone_number": m_num,
            "verified_count_at_txn": threshold_cnt,
            "note": f"Milestone #{m_num} unlocked ({threshold_cnt} verified customers joined via {clean_code})",
            "actor": "system",
            "created_at": _now_iso(),
        }
        _insert_ledger_txn(txn, db)
        newly_awarded.append(txn)
    return newly_awarded


def handle_order_delivered(order_id: str, delivery_info: Dict[str, Any], db: Session) -> Tuple[Optional[Dict[str, Any]], List[Dict[str, Any]]]:
    """Qualify any pending partner referral claim on delivery and award milestone Wallet reward."""
    str_oid = str(order_id or "").strip()
    if not str_oid:
        return None, []

    matched_claim = None
    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            matched_claim = mdb.partner_referral_claims.find_one({"order_id": str_oid})
            if matched_claim:
                matched_claim["_id"] = str(matched_claim["_id"])
    if not matched_claim:
        row = db.query(models.PartnerReferralClaim).filter(models.PartnerReferralClaim.order_id == str_oid).first()
        if row:
            matched_claim = {
                "claim_uid": row.claim_uid,
                "partner_code": row.partner_code,
                "customer_key": row.customer_key,
                "customer_phone": row.customer_phone,
                "customer_name": row.customer_name,
                "order_id": row.order_id,
                "status": row.status,
                "created_at": row.created_at,
                "qualified_at": row.qualified_at,
            }

    # Backfill if delivery_info carried a partner code not yet claimed
    if not matched_claim:
        p_code = normalize_code((delivery_info or {}).get("partner_referral_code") or (delivery_info or {}).get("coupon_code"))
        if p_code:
            matched_claim = record_referral_claim_on_order(
                partner_code=p_code,
                order_id=str_oid,
                customer_phone=(delivery_info or {}).get("phone", ""),
                customer_name=(delivery_info or {}).get("name", ""),
                user_id=(delivery_info or {}).get("user_id", ""),
                db=db,
            )

    if not matched_claim or str(matched_claim.get("status") or "").lower() != "pending":
        return None, []

    p_code = normalize_code(matched_claim["partner_code"])
    coupon = get_coupon_by_code(p_code, db, active_only=False)
    if not coupon:
        return None, []

    all_claims = _get_claims_for_code(p_code, db)
    cust_key = matched_claim["customer_key"]
    cust_phone = matched_claim.get("customer_phone", "")
    already_qualified = any(
        str(c.get("status") or "").lower() == "qualified"
        and (c.get("customer_key") == cust_key or (cust_phone and c.get("customer_phone") == cust_phone))
        for c in all_claims
    )
    if already_qualified:
        matched_claim["status"] = "void"
        _upsert_claim(matched_claim, db)
        return coupon, []

    matched_claim["status"] = "qualified"
    matched_claim["qualified_at"] = _now_iso()
    _upsert_claim(matched_claim, db)

    qualified_total = sum(
        1 for c in _get_claims_for_code(p_code, db)
        if str(c.get("status") or "").lower() == "qualified"
    )
    newly_awarded = _award_milestones_if_reached(coupon, qualified_total, db)
    return coupon, newly_awarded


def handle_order_cancelled(order_id: str, db: Session) -> None:
    str_oid = str(order_id or "").strip()
    if not str_oid:
        return
    claims_to_void: List[Dict[str, Any]] = []
    if mongo_db.is_mongo_active():
        mdb = mongo_db.get_mongo_db()
        if mdb is not None:
            for d in mdb.partner_referral_claims.find({"order_id": str_oid, "status": "pending"}):
                d["_id"] = str(d["_id"])
                claims_to_void.append(d)
    for r in db.query(models.PartnerReferralClaim).filter(
        models.PartnerReferralClaim.order_id == str_oid,
        models.PartnerReferralClaim.status == "pending",
    ).all():
        if not any(c["claim_uid"] == r.claim_uid for c in claims_to_void):
            claims_to_void.append({
                "claim_uid": r.claim_uid,
                "partner_code": r.partner_code,
                "customer_key": r.customer_key,
                "customer_phone": r.customer_phone,
                "customer_name": r.customer_name,
                "order_id": r.order_id,
                "status": "pending",
                "created_at": r.created_at,
                "qualified_at": None,
            })
    for c in claims_to_void:
        c["status"] = "void"
        _upsert_claim(c, db)


def _build_partner_summary_card(coupon: Dict[str, Any], db: Session, include_customers: bool = True) -> Dict[str, Any]:
    clean = normalize_code(coupon.get("code"))
    claims = _get_claims_for_code(clean, db)
    ledger = _get_ledger_for_code(clean, db)

    verified = [c for c in claims if str(c.get("status") or "").lower() == "qualified"]
    pending = [c for c in claims if str(c.get("status") or "").lower() == "pending"]

    total_earned = round(sum(float(t.get("amount_rupees") or 0.0) for t in ledger if float(t.get("amount_rupees") or 0.0) > 0), 2)
    total_paid = round(sum(-float(t.get("amount_rupees") or 0.0) for t in ledger if float(t.get("amount_rupees") or 0.0) < 0), 2)
    balance = round(max(0.0, total_earned - total_paid), 2)

    target = max(1, int(coupon.get("milestone_target") or 20))
    repeat = bool(coupon.get("repeat_milestone", True))
    v_count = len(verified)
    if repeat:
        progress_current = v_count % target
        next_milestone_at = ((v_count // target) + 1) * target
        remaining = next_milestone_at - v_count
    else:
        progress_current = min(v_count, target)
        next_milestone_at = target
        remaining = max(0, target - v_count)

    res = {
        **coupon,
        "verified_count": v_count,
        "pending_count": len(pending),
        "progress_current": progress_current,
        "progress_target": target,
        "next_milestone_at": next_milestone_at,
        "remaining_to_next": remaining,
        "total_earned_rupees": total_earned,
        "total_paid_rupees": total_paid,
        "wallet_balance_rupees": balance,
        "ledger": ledger[:25],
    }
    if include_customers:
        res["recent_claims"] = claims[:30]
    else:
        # Mask customer phone numbers for partner privacy view
        safe_claims = []
        for c in verified[:20]:
            ph = str(c.get("customer_phone") or "")
            masked_ph = (ph[:2] + "******" + ph[-2:]) if len(ph) >= 4 else "Customer"
            safe_claims.append({
                "customer_name": c.get("customer_name") or "Dropzyy Customer",
                "masked_phone": masked_ph,
                "status": c.get("status"),
                "qualified_at": c.get("qualified_at") or c.get("created_at"),
            })
        res["recent_verified"] = safe_claims
    return res


def create_partner_code(payload_dict: Dict[str, Any], db: Session) -> Dict[str, Any]:
    clean_code = normalize_code(payload_dict.get("code"))
    if len(clean_code) < 2:
        raise HTTPException(status_code=400, detail="Partner code must be at least 2 alphanumeric characters.")
    existing = get_coupon_by_code(clean_code, db, active_only=False)
    if existing:
        raise HTTPException(status_code=400, detail=f"Code '{clean_code}' already exists!")
    saved = _upsert_coupon_dual({**payload_dict, "code": clean_code, "id": str(int(time.time() * 1000))}, db)
    return _build_partner_summary_card(saved, db, include_customers=True)


def update_partner_code(code: str, patch_dict: Dict[str, Any], db: Session) -> Dict[str, Any]:
    clean_code = normalize_code(code)
    existing = get_coupon_by_code(clean_code, db, active_only=False)
    if not existing or not existing.get("is_partner_code"):
        raise HTTPException(status_code=404, detail=f"Shopkeeper code '{clean_code}' not found.")

    merged = {**existing}
    for k, v in patch_dict.items():
        if v is not None:
            merged[k] = v
    saved = _upsert_coupon_dual(merged, db)
    return _build_partner_summary_card(saved, db, include_customers=True)


def delete_partner_code(code: str, db: Session) -> bool:
    clean_code = normalize_code(code)
    if mongo_db.is_mongo_active():
        mongo_db.mongo_delete_coupon(clean_code)
    row = db.query(models.Coupon).filter(models.Coupon.code == clean_code).first()
    if row:
        db.delete(row)
        db.commit()
    return True


def list_partner_codes_summary(db: Session) -> List[Dict[str, Any]]:
    raw = get_all_partner_codes_raw(db)
    return [_build_partner_summary_card(c, db, include_customers=True) for c in raw]


def admin_partner_wallet_action(
    code: str,
    amount_rupees: float,
    action_type: str,
    note: str,
    actor: str,
    db: Session,
) -> Dict[str, Any]:
    clean_code = normalize_code(code)
    existing = get_coupon_by_code(clean_code, db, active_only=False)
    if not existing or not existing.get("is_partner_code"):
        raise HTTPException(status_code=404, detail=f"Shopkeeper code '{clean_code}' not found.")

    summary = _build_partner_summary_card(existing, db, include_customers=True)
    amt = round(float(amount_rupees or 0.0), 2)
    if amt <= 0:
        raise HTTPException(status_code=400, detail="Amount must be greater than 0.")

    act = str(action_type or "payout").strip().lower()
    if act in ("payout", "debit"):
        cur_bal = float(summary.get("wallet_balance_rupees") or 0.0)
        if amt > cur_bal + 0.01:
            raise HTTPException(status_code=400, detail=f"Cannot settle ₹{amt}; available Partner Wallet balance is ₹{cur_bal}.")
        delta = -amt
        txn_type = "ADMIN_PAYOUT" if act == "payout" else "ADMIN_DEBIT"
        default_note = f"Settled ₹{amt} payout via UPI/Cash" if act == "payout" else f"Admin debit ₹{amt}"
    else:
        delta = amt
        txn_type = "ADMIN_CREDIT"
        default_note = f"Admin Partner Wallet bonus +₹{amt}"

    _insert_ledger_txn({
        "txn_id": f"PWT-{clean_code}-{uuid.uuid4().hex[:8].upper()}",
        "partner_code": clean_code,
        "partner_phone": normalize_phone_10(existing.get("partner_phone")),
        "txn_type": txn_type,
        "amount_rupees": delta,
        "milestone_number": 0,
        "verified_count_at_txn": summary.get("verified_count", 0),
        "note": str(note or "").strip()[:240] or default_note,
        "actor": actor or "admin",
        "created_at": _now_iso(),
    }, db)
    return _build_partner_summary_card(existing, db, include_customers=True)


def get_authenticated_partner_codes_for_user(user_obj: Dict[str, Any], db: Session) -> List[Dict[str, Any]]:
    if not user_obj:
        return []
    u_phone = normalize_phone_10(user_obj.get("phone"))
    u_name = str(user_obj.get("username") or "").strip().lower()
    if not u_phone and not u_name:
        return []

    matched = []
    for c in get_all_partner_codes_raw(db):
        if c.get("is_active") is False:
            continue
        p_phone = normalize_phone_10(c.get("partner_phone"))
        if (len(u_phone) == 10 and p_phone == u_phone) or (u_name and normalize_code(c.get("code")).lower() == u_name):
            matched.append(c)
    return matched


def get_partner_wallet_summary_for_user(user_obj: Dict[str, Any], db: Session) -> Dict[str, Any]:
    raw_matched = get_authenticated_partner_codes_for_user(user_obj, db)
    if not raw_matched:
        return {"has_partner_codes": False, "codes": [], "total_balance_rupees": 0.0, "total_earned_rupees": 0.0, "total_paid_rupees": 0.0}

    matched = [_build_partner_summary_card(c, db, include_customers=False) for c in raw_matched]
    total_bal = round(sum(float(x.get("wallet_balance_rupees") or 0.0) for x in matched), 2)
    total_earned = round(sum(float(x.get("total_earned_rupees") or 0.0) for x in matched), 2)
    total_paid = round(sum(float(x.get("total_paid_rupees") or 0.0) for x in matched), 2)
    return {
        "has_partner_codes": len(matched) > 0,
        "codes": matched,
        "total_balance_rupees": total_bal,
        "total_earned_rupees": total_earned,
        "total_paid_rupees": total_paid,
    }


def redeem_partner_wallet_on_order(
    user_obj: Dict[str, Any],
    order_id: str,
    max_payable_rupees: float,
    db: Session,
) -> Tuple[float, List[Dict[str, Any]]]:
    """Spend up to the full Partner Wallet Rupee balance directly on an authenticated user's order."""
    cap = round(max(0.0, float(max_payable_rupees or 0.0)), 2)
    if cap <= 0 or not order_id or not user_obj:
        return 0.0, []

    raw_matched = get_authenticated_partner_codes_for_user(user_obj, db)
    if not raw_matched:
        return 0.0, []

    left = cap
    total_deducted = 0.0
    deductions: List[Dict[str, Any]] = []
    actor_uname = str(user_obj.get("username") or "customer").strip() or "customer"

    for c in raw_matched:
        if left <= 0:
            break
        summ = _build_partner_summary_card(c, db, include_customers=False)
        avail = round(float(summ.get("wallet_balance_rupees") or 0.0), 2)
        if avail <= 0:
            continue
        take = round(min(left, avail), 2)
        if take <= 0:
            continue
        clean_code = normalize_code(c.get("code"))
        _insert_ledger_txn({
            "txn_id": f"PWT-ORD-{clean_code}-{uuid.uuid4().hex[:8].upper()}",
            "partner_code": clean_code,
            "partner_phone": normalize_phone_10(c.get("partner_phone")),
            "txn_type": "ORDER_REDEEM",
            "amount_rupees": -take,
            "milestone_number": 0,
            "verified_count_at_txn": int(summ.get("verified_count") or 0),
            "note": f"Used ₹{take} Partner Wallet on Order #{order_id}",
            "actor": actor_uname,
            "created_at": _now_iso(),
        }, db)
        deductions.append({"partner_code": clean_code, "amount_rupees": take})
        total_deducted = round(total_deducted + take, 2)
        left = round(left - take, 2)

    return total_deducted, deductions


def refund_partner_wallet_on_cancel(order_id: str, delivery_info: Dict[str, Any], db: Session) -> float:
    """Idempotently restore any Partner Wallet balance redeemed on a cancelled order."""
    str_oid = str(order_id or "").strip()
    deductions = (delivery_info or {}).get("partner_wallet_deductions") or []
    if not str_oid or not isinstance(deductions, list) or not deductions:
        return 0.0

    refunded_total = 0.0
    for d in deductions:
        if not isinstance(d, dict):
            continue
        clean_code = normalize_code(d.get("partner_code"))
        amt = round(float(d.get("amount_rupees") or 0.0), 2)
        if not clean_code or amt <= 0:
            continue
        ref_tid = f"PWT-REF-{clean_code}-{str_oid}"
        existing_txns = _get_ledger_for_code(clean_code, db)
        if any(str(t.get("txn_id") or "") == ref_tid for t in existing_txns):
            continue
        coupon = get_coupon_by_code(clean_code, db, active_only=False) or {}
        _insert_ledger_txn({
            "txn_id": ref_tid,
            "partner_code": clean_code,
            "partner_phone": normalize_phone_10(coupon.get("partner_phone")),
            "txn_type": "ORDER_REFUND",
            "amount_rupees": amt,
            "milestone_number": 0,
            "verified_count_at_txn": 0,
            "note": f"Auto-refund ₹{amt} from cancelled Order #{str_oid}",
            "actor": "system",
            "created_at": _now_iso(),
        }, db)
        refunded_total = round(refunded_total + amt, 2)

    return refunded_total
