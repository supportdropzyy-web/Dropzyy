"""
Dropzyy 3-Timing-Slot Grocery Delivery Engine
Manages configurable Morning / Afternoon / Evening grocery delivery windows,
IST cutoff calculations, next-day booking rollover, per-village slot filters,
capacity limits, and strict server-side checkout validation.
"""
import copy
import datetime
import json
import re
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_GROCERY_SLOTS: List[Dict[str, Any]] = [
    {
        "id": "morning",
        "label": "Morning",
        "start_time": "08:00",
        "end_time": "11:00",
        "cutoff_mins": 30,
        "cutoff_time": "07:30",
        "enabled": True,
        "max_orders": 0,
    },
    {
        "id": "afternoon",
        "label": "Afternoon",
        "start_time": "13:00",
        "end_time": "16:00",
        "cutoff_mins": 30,
        "cutoff_time": "12:30",
        "enabled": True,
        "max_orders": 0,
    },
    {
        "id": "evening",
        "label": "Evening",
        "start_time": "17:00",
        "end_time": "20:00",
        "cutoff_mins": 30,
        "cutoff_time": "16:30",
        "enabled": True,
        "max_orders": 0,
    },
]

CANONICAL_SLOT_IDS = ("morning", "afternoon", "evening")
_KIRANA_CATEGORY_SET = {
    "staples", "oil", "dairy", "vegetables", "cleaning",
    "personal_care", "pooja", "grocery", "kirana",
    "beverages", "household", "spices", "masala",
}


def get_ist_now() -> datetime.datetime:
    """Return current naive datetime in IST (UTC+05:30)."""
    return datetime.datetime.utcnow() + datetime.timedelta(hours=5, minutes=30)


def parse_hhmm(raw: Any, fallback: str = "08:00") -> Tuple[int, int, str]:
    """Parse HH:MM 24h time string into (hour, minute, normalized_hhmm)."""
    txt = str(raw or "").strip()
    m = re.match(r"^(\d{1,2}):(\d{2})$", txt)
    if m:
        hh = int(m.group(1))
        mm = int(m.group(2))
        if 0 <= hh <= 23 and 0 <= mm <= 59:
            return hh, mm, f"{hh:02d}:{mm:02d}"
    fh, fm = map(int, fallback.split(":"))
    return fh, fm, f"{fh:02d}:{fm:02d}"


def hhmm_to_minutes(hhmm: str) -> int:
    hh, mm, _ = parse_hhmm(hhmm)
    return hh * 60 + mm


def format_time_12h(hhmm: str) -> str:
    """Format HH:MM 24h string into compact 12h string like '8:00 AM'."""
    hh, mm, _ = parse_hhmm(hhmm)
    ampm = "AM" if hh < 12 else "PM"
    h12 = hh % 12
    if h12 == 0:
        h12 = 12
    return f"{h12}:{mm:02d} {ampm}"


def _parse_bool(val: Any, default: bool = True) -> bool:
    if isinstance(val, bool):
        return val
    if val is None:
        return default
    if isinstance(val, (int, float)):
        return bool(val)
    s = str(val).strip().lower()
    if s in ("0", "false", "no", "off", ""):
        return False
    if s in ("1", "true", "yes", "on"):
        return True
    return default


def parse_location_slot_ids(raw_val: Any) -> List[str]:
    """Parse comma-separated or list of allowed slot IDs. Empty list = all enabled slots allowed."""
    if raw_val is None:
        return []
    if isinstance(raw_val, list):
        items = raw_val
    else:
        txt = str(raw_val).strip()
        if not txt or txt.lower() in ("all", "*"):
            return []
        items = [x.strip() for x in txt.split(",") if x.strip()]
    out: List[str] = []
    for item in items:
        cid = str(item).strip().lower()
        if cid in CANONICAL_SLOT_IDS and cid not in out:
            out.append(cid)
    return out


def format_location_slot_ids(raw_val: Any) -> str:
    ids = parse_location_slot_ids(raw_val)
    if not ids or set(ids) == set(CANONICAL_SLOT_IDS):
        return ""
    return ",".join(ids)


def normalize_grocery_slots(raw_slots: Any, strict: bool = False) -> List[Dict[str, Any]]:
    """
    Normalize raw JSON/list into the canonical 3 slots (morning, afternoon, evening).
    When strict=True, raises ValueError on invalid times or labels.
    """
    parsed = raw_slots
    if isinstance(raw_slots, str):
        s = raw_slots.strip()
        if s:
            try:
                parsed = json.loads(s)
            except Exception:
                parsed = None
        else:
            parsed = None

    by_id: Dict[str, Dict[str, Any]] = {}
    if isinstance(parsed, list):
        for idx, item in enumerate(parsed):
            if not isinstance(item, dict):
                continue
            raw_id = str(item.get("id") or "").strip().lower()
            target_id = raw_id if raw_id in CANONICAL_SLOT_IDS else (
                CANONICAL_SLOT_IDS[idx] if idx < len(CANONICAL_SLOT_IDS) else None
            )
            if target_id:
                by_id[target_id] = item

    normalized: List[Dict[str, Any]] = []
    for default_slot in DEFAULT_GROCERY_SLOTS:
        sid = default_slot["id"]
        src = by_id.get(sid, {})
        label = str(src.get("label") or default_slot["label"]).strip()[:32]
        if not label:
            if strict:
                raise ValueError(f"Slot '{sid}' label cannot be empty.")
            label = default_slot["label"]

        _, _, s_hhmm = parse_hhmm(src.get("start_time"), default_slot["start_time"])
        _, _, e_hhmm = parse_hhmm(src.get("end_time"), default_slot["end_time"])
        if strict:
            if not re.match(r"^\d{1,2}:\d{2}$", str(src.get("start_time") or "")):
                raise ValueError(f"Invalid start time for slot '{label}'. Use HH:MM format.")
            if not re.match(r"^\d{1,2}:\d{2}$", str(src.get("end_time") or "")):
                raise ValueError(f"Invalid end time for slot '{label}'. Use HH:MM format.")
        s_mins = hhmm_to_minutes(s_hhmm)
        e_mins = hhmm_to_minutes(e_hhmm)
        if e_mins <= s_mins:
            if strict:
                raise ValueError(f"Slot '{label}' end time must be after start time.")
            s_hhmm = default_slot["start_time"]
            e_hhmm = default_slot["end_time"]
            s_mins = hhmm_to_minutes(s_hhmm)
            e_mins = hhmm_to_minutes(e_hhmm)

        raw_cut_time = str(src.get("cutoff_time") or "").strip()
        if raw_cut_time:
            if strict and not re.match(r"^\d{1,2}:\d{2}$", raw_cut_time):
                raise ValueError(f"Invalid Book Before time for slot '{label}'. Use HH:MM format.")
            _, _, cut_hhmm = parse_hhmm(raw_cut_time, default_slot["cutoff_time"])
            c_mins = hhmm_to_minutes(cut_hhmm)
            if c_mins > e_mins:
                if strict:
                    raise ValueError(f"Slot '{label}' Book Before time ({format_time_12h(cut_hhmm)}) cannot be after end time ({format_time_12h(e_hhmm)}).")
                cut_hhmm = e_hhmm
                c_mins = e_mins
            cutoff = max(0, min(360, s_mins - c_mins))
        else:
            try:
                cutoff = int(src.get("cutoff_mins") if src.get("cutoff_mins") is not None else default_slot["cutoff_mins"])
            except (TypeError, ValueError):
                cutoff = default_slot["cutoff_mins"]
            cutoff = max(0, min(360, cutoff))
            c_mins = max(0, s_mins - cutoff)
            cut_hhmm = f"{c_mins // 60:02d}:{c_mins % 60:02d}"

        try:
            max_ord = int(src.get("max_orders") if src.get("max_orders") is not None else default_slot["max_orders"])
        except (TypeError, ValueError):
            max_ord = 0
        max_ord = max(0, min(10000, max_ord))

        enabled = _parse_bool(src.get("enabled"), default_slot["enabled"])
        window_str = f"{format_time_12h(s_hhmm)} - {format_time_12h(e_hhmm)}"
        normalized.append({
            "id": sid,
            "label": label,
            "start_time": s_hhmm,
            "end_time": e_hhmm,
            "display_window": window_str,
            "cutoff_mins": cutoff,
            "cutoff_time": cut_hhmm,
            "enabled": enabled,
            "max_orders": max_ord,
        })

    if strict and not any(sl["enabled"] for sl in normalized):
        # Allow turning all individual slots off only if master toggle is off, else require >=1 enabled
        pass
    return normalized


def is_grocery_item_payload(raw_id: str, supplier_store_type: str = "", category: str = "", is_direct_mandi: bool = False) -> bool:
    """Match checkout item against Grocery/Parchi timing slot requirement."""
    pid = str(raw_id or "").strip().lower()
    if pid == "kirana_parchi" or pid.startswith("kirana_parchi__"):
        return True
    if is_direct_mandi:
        return True
    st = str(supplier_store_type or "").strip().lower()
    if st == "kirana":
        return True
    if st == "restaurant":
        return False
    cat = str(category or "").strip().lower()
    if cat in _KIRANA_CATEGORY_SET:
        return True
    return False


def format_slot_display(slot_date: str, slot_label: str, slot_window: str, now_ist: Optional[datetime.datetime] = None) -> str:
    if not slot_label and not slot_window:
        return ""
    now_ref = now_ist or get_ist_now()
    today_s = now_ref.strftime("%Y-%m-%d")
    tmrw_s = (now_ref + datetime.timedelta(days=1)).strftime("%Y-%m-%d")
    if slot_date == today_s:
        day_txt = "Today"
    elif slot_date == tmrw_s:
        day_txt = "Tomorrow"
    elif slot_date:
        try:
            day_txt = datetime.datetime.strptime(slot_date, "%Y-%m-%d").strftime("%d %b")
        except Exception:
            day_txt = slot_date
    else:
        day_txt = ""
    parts = [p for p in (day_txt, slot_label) if p]
    head = " • ".join(parts)
    return f"{head} ({slot_window})" if (head and slot_window) else (head or slot_window)


def collect_booked_slot_counts(target_dates: List[str], db=None, mongo_db_mod=None) -> Dict[Tuple[str, str], int]:
    """Count non-cancelled orders already booked for target_dates keyed by (slot_date, slot_id)."""
    counts: Dict[Tuple[str, str], int] = {}
    if not target_dates:
        return counts
    date_set = set(target_dates)
    seen_order_ids = set()

    if mongo_db_mod and getattr(mongo_db_mod, "is_mongo_active", None) and mongo_db_mod.is_mongo_active():
        try:
            m_db = mongo_db_mod.get_mongo_db()
            if m_db is not None:
                cursor = m_db.orders.find(
                    {"delivery.grocery_slot_date": {"$in": list(date_set)}},
                    {"id": 1, "status": 1, "delivery.grocery_slot_date": 1, "delivery.grocery_slot_id": 1},
                )
                for doc in cursor:
                    oid = str(doc.get("id") or doc.get("_id") or "")
                    if oid:
                        seen_order_ids.add(oid)
                    st_l = str(doc.get("status") or "").strip().lower()
                    if "cancel" in st_l:
                        continue
                    deliv = doc.get("delivery") if isinstance(doc.get("delivery"), dict) else {}
                    sd = str(deliv.get("grocery_slot_date") or "").strip()
                    sid = str(deliv.get("grocery_slot_id") or "").strip().lower()
                    if sd in date_set and sid in CANONICAL_SLOT_IDS:
                        counts[(sd, sid)] = counts.get((sd, sid), 0) + 1
                return counts
        except Exception:
            pass

    if db is not None:
        try:
            import models
            rows = (
                db.query(models.Order)
                .filter(models.Order.delivery_json.contains("grocery_slot_date"))
                .all()
            )
            for row in rows:
                if row.id in seen_order_ids:
                    continue
                st_l = str(row.status or "").strip().lower()
                if "cancel" in st_l:
                    continue
                try:
                    deliv = json.loads(row.delivery_json) if row.delivery_json else {}
                except Exception:
                    deliv = {}
                if not isinstance(deliv, dict):
                    continue
                sd = str(deliv.get("grocery_slot_date") or "").strip()
                sid = str(deliv.get("grocery_slot_id") or "").strip().lower()
                if sd in date_set and sid in CANONICAL_SLOT_IDS:
                    counts[(sd, sid)] = counts.get((sd, sid), 0) + 1
        except Exception:
            pass

    return counts


def compute_available_grocery_slots(
    settings_dict: Dict[str, Any],
    location_dict: Optional[Dict[str, Any]] = None,
    booked_counts: Optional[Dict[Tuple[str, str], int]] = None,
    now_ist: Optional[datetime.datetime] = None,
) -> Dict[str, Any]:
    """Compute Today & Tomorrow grocery delivery slot availability in IST."""
    now_ref = now_ist or get_ist_now()
    today_dt = now_ref.date()
    tmrw_dt = today_dt + datetime.timedelta(days=1)
    today_str = today_dt.strftime("%Y-%m-%d")
    tmrw_str = tmrw_dt.strftime("%Y-%m-%d")

    slots_enabled = _parse_bool(settings_dict.get("grocery_slots_enabled"), True)
    allow_next_day = _parse_bool(settings_dict.get("grocery_slots_allow_next_day"), True)
    slots_cfg = normalize_grocery_slots(settings_dict.get("grocery_slots") or settings_dict.get("grocery_slots_json"))

    loc_city = str((location_dict or {}).get("city") or (location_dict or {}).get("area") or "").strip()
    loc_allowed_ids = parse_location_slot_ids((location_dict or {}).get("grocery_slot_ids"))
    counts = booked_counts or {}

    day_specs = [
        ("today", today_dt, today_str, f"Today ({today_dt.strftime('%d %b')})"),
    ]
    if allow_next_day:
        day_specs.append(("tomorrow", tmrw_dt, tmrw_str, f"Tomorrow ({tmrw_dt.strftime('%d %b')})"))

    days_out: List[Dict[str, Any]] = []
    recommended_slot: Optional[Dict[str, Any]] = None

    for day_key, d_date, d_str, d_label in day_specs:
        day_slots: List[Dict[str, Any]] = []
        for sl in slots_cfg:
            sid = sl["id"]
            if not sl["enabled"]:
                continue
            allowed_here = (not loc_allowed_ids) or (sid in loc_allowed_ids)
            if not allowed_here:
                continue

            sh, sm, _ = parse_hhmm(sl["start_time"])
            start_dt = datetime.datetime.combine(d_date, datetime.time(sh, sm))
            if sl.get("cutoff_time"):
                ch, cm, cut_hhmm = parse_hhmm(sl["cutoff_time"])
                cutoff_dt = datetime.datetime.combine(d_date, datetime.time(ch, cm))
            else:
                cutoff_dt = start_dt - datetime.timedelta(minutes=int(sl["cutoff_mins"]))
                cut_hhmm = cutoff_dt.strftime("%H:%M")
            cutoff_label = format_time_12h(cut_hhmm)

            booked = int(counts.get((d_str, sid), 0))
            max_ord = int(sl["max_orders"] or 0)
            remaining = max(0, max_ord - booked) if max_ord > 0 else None

            is_closed_by_time = (day_key == "today") and (now_ref >= cutoff_dt)
            is_full = (max_ord > 0) and (booked >= max_ord)
            is_selectable = bool(slots_enabled and not is_closed_by_time and not is_full)

            if not slots_enabled:
                status_val = "disabled"
                status_msg = "Slots paused"
            elif is_closed_by_time:
                status_val = "closed"
                status_msg = f"Closed at {cutoff_label}"
            elif is_full:
                status_val = "full"
                status_msg = "Slot Full"
            else:
                status_val = "open"
                if remaining is not None:
                    status_msg = f"{remaining} left" if remaining <= 10 else "Available"
                else:
                    status_msg = f"Book before {cutoff_label}" if day_key == "today" else "Open for booking"

            slot_entry = {
                "id": sid,
                "label": sl["label"],
                "start_time": sl["start_time"],
                "end_time": sl["end_time"],
                "display_window": sl["display_window"],
                "cutoff_mins": sl["cutoff_mins"],
                "cutoff_time": cut_hhmm,
                "cutoff_time_label": cutoff_label,
                "max_orders": max_ord,
                "booked_count": booked,
                "remaining_count": remaining,
                "day_key": day_key,
                "slot_date": d_str,
                "day_label": "Today" if day_key == "today" else "Tomorrow",
                "status": status_val,
                "status_note": status_msg,
                "is_selectable": is_selectable,
                "full_label": format_slot_display(d_str, sl["label"], sl["display_window"], now_ist=now_ref),
            }
            day_slots.append(slot_entry)
            if is_selectable and recommended_slot is None:
                recommended_slot = copy.deepcopy(slot_entry)

        days_out.append({
            "day_key": day_key,
            "date": d_str,
            "label": d_label,
            "has_open_slots": any(s["is_selectable"] for s in day_slots),
            "slots": day_slots,
        })

    return {
        "enabled": slots_enabled,
        "allow_next_day": allow_next_day,
        "now_ist": now_ref.strftime("%Y-%m-%d %H:%M IST"),
        "today_date": today_str,
        "tomorrow_date": tmrw_str,
        "location_city": loc_city,
        "location_restricted_slot_ids": loc_allowed_ids,
        "slots_config": slots_cfg,
        "days": days_out,
        "recommended_slot": recommended_slot,
    }


def validate_order_grocery_slot(
    requested_slot_id: Optional[str],
    requested_slot_date: Optional[str],
    settings_dict: Dict[str, Any],
    location_dict: Optional[Dict[str, Any]],
    has_grocery_or_parchi: bool,
    booked_counts: Optional[Dict[Tuple[str, str], int]] = None,
    now_ist: Optional[datetime.datetime] = None,
) -> Optional[Dict[str, Any]]:
    """
    Validate and resolve canonical delivery slot info for an order.
    Returns None if order has no grocery/parchi items or grocery slots feature is OFF.
    Raises ValueError with customer-facing reason when invalid/closed/full.
    """
    if not has_grocery_or_parchi:
        return None
    if not _parse_bool(settings_dict.get("grocery_slots_enabled"), True):
        return None

    avail = compute_available_grocery_slots(
        settings_dict=settings_dict,
        location_dict=location_dict,
        booked_counts=booked_counts,
        now_ist=now_ist,
    )

    req_sid = str(requested_slot_id or "").strip().lower()
    req_date = str(requested_slot_date or "").strip()

    if not req_sid or not req_date:
        raise ValueError("Please select a Grocery delivery time slot before placing your order.")

    for day in avail["days"]:
        if day["date"] == req_date:
            for sl in day["slots"]:
                if sl["id"] == req_sid:
                    if not sl["is_selectable"]:
                        raise ValueError(
                            f"{sl['day_label']}'s {sl['label']} slot ({sl['display_window']}) is {sl['status_note']}. Please choose another available delivery slot."
                        )
                    return {
                        "grocery_slot_id": sl["id"],
                        "grocery_slot_date": sl["slot_date"],
                        "grocery_slot_day": sl["day_label"],
                        "grocery_slot_label": sl["label"],
                        "grocery_slot_window": sl["display_window"],
                        "grocery_slot_display": sl["full_label"],
                    }
            raise ValueError(
                f"The selected slot '{req_sid}' is not available for {avail['location_city'] or 'this location'}."
            )

    raise ValueError("Selected delivery date is invalid or no longer accepting bookings. Please choose Today or Tomorrow.")
