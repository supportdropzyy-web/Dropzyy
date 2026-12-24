"""
Dropzyy 1 - SQLAlchemy Database Models
"""
import datetime
import json
from sqlalchemy import Column, Integer, String, Float, ForeignKey, DateTime, Text, Boolean
from sqlalchemy.orm import relationship
from database import Base

class User(Base):
    __tablename__ = "users"

    id = Column(Integer, primary_key=True, index=True)
    username = Column(String, unique=True, index=True, nullable=True)
    email = Column(String, unique=True, index=True, nullable=True)
    password_hash = Column(String, nullable=False)
    full_name = Column(String, nullable=False)
    role = Column(String, default="customer") # 'admin', 'supplier', 'customer'
    supplier_company_name = Column(String, nullable=True) # e.g. 'Ramesh Kirana Wholesale Co.'
    phone = Column(String, nullable=True)
    street_address = Column(String, nullable=True)
    city = Column(String, nullable=True)
    region = Column(String, nullable=True, default="Jalgaon")
    store_type = Column(String, nullable=True, default="restaurant") # 'restaurant', 'kirana', 'both'
    pincode = Column(String, nullable=True)
    is_verified = Column(Boolean, default=False)
    store_open = Column(Boolean, default=True)
    open_time = Column(String, default="08:00 AM")
    close_time = Column(String, default="10:00 PM")
    banner_image = Column(String, nullable=True) # Restaurant / Store Front Image / Banner
    telegram_chat_id = Column(String, nullable=True) # Connected Telegram Chat ID for kitchen order alerts

    menu_card_image = Column(String, nullable=True) # Full Restaurant Menu Card Image
    max_devices = Column(Integer, default=1) # Maximum concurrent login devices allowed (Admin configurable, default 1)
    referred_by_code = Column(String, nullable=True, index=True)
    auth_provider = Column(String, default="password") # 'password' or 'google'
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

    products = relationship("Product", back_populates="supplier_user")
    device_sessions = relationship("UserDeviceSession", back_populates="user", cascade="all, delete-orphan")

class UserDeviceSession(Base):
    __tablename__ = "user_device_sessions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, ForeignKey("users.id", ondelete="CASCADE"), index=True, nullable=False)
    device_id = Column(String, index=True, nullable=False)
    device_name = Column(String, nullable=True) # e.g. 'Chrome on Windows PC', 'Safari on iPhone'
    ip_address = Column(String, nullable=True)
    user_agent = Column(String, nullable=True)
    is_active = Column(Boolean, default=True)
    last_active_at = Column(DateTime, default=datetime.datetime.utcnow)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

    user = relationship("User", back_populates="device_sessions")

class Supplier(Base):
    __tablename__ = "suppliers"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String, nullable=False)
    contact_person = Column(String, nullable=True)
    phone = Column(String, nullable=True)
    city = Column(String, nullable=True)

    products = relationship("Product", back_populates="supplier")

class Product(Base):
    __tablename__ = "products"

    id = Column(String, primary_key=True, index=True)
    title = Column(String, nullable=False)
    category = Column(String, index=True, nullable=False)
    price = Column(Float, nullable=False)
    original_price = Column(Float, nullable=False)
    unit = Column(String, nullable=False)
    rating = Column(Float, default=0.0)
    reviews_count = Column(Integer, default=0)
    image = Column(String, nullable=False)
    badge = Column(String, default="Fresh")
    discount = Column(String, default="10% OFF")
    description = Column(Text, nullable=True)
    nutrition = Column(Text, nullable=True)
    supplier_name = Column(String, default="Dropzyy")
    is_online = Column(Boolean, default=True)
    in_stock = Column(Boolean, default=True)
    stock_quantity = Column(Integer, default=50)
    show_stock_to_customer = Column(Boolean, default=True)
    service_region = Column(String, default="All")
    service_cities = Column(Text, default="")
    is_deal_item = Column(Boolean, default=False)
    deal_min_order = Column(Float, default=200.0)
    max_qty_per_order = Column(Integer, default=1)
    deal_frequency = Column(String, default="daily")
    grocery_shelf = Column(String, default="")                  # '', 'top_picks', 'grab_or_gone', 'both'
    shelf_priority = Column(Integer, default=100)               # Lower shows first in Grocery shelves
    mfg_date = Column(String, default="")                       # Optional Grocery manufacturing date (YYYY-MM-DD)
    expiry_date = Column(String, default="")                    # Optional Grocery expiry date (YYYY-MM-DD)
    variants_json = Column(Text, default="")                    # JSON list of pack-size/flavor variants [{name, price, original_price}]

    supplier_id = Column(Integer, ForeignKey("suppliers.id"), nullable=True)
    supplier_user_id = Column(Integer, ForeignKey("users.id"), nullable=True)

    supplier = relationship("Supplier", back_populates="products")
    supplier_user = relationship("User", back_populates="products")

    @property
    def variants(self):
        raw = self.variants_json
        if not raw:
            return None
        try:
            parsed = json.loads(raw)
            return parsed if isinstance(parsed, list) and len(parsed) > 0 else None
        except Exception:
            return None

    @variants.setter
    def variants(self, value):
        if not value:
            self.variants_json = ""
        elif isinstance(value, str):
            self.variants_json = value
        else:
            try:
                self.variants_json = json.dumps(value)
            except Exception:
                self.variants_json = ""

class Order(Base):
    __tablename__ = "orders"

    id = Column(String, primary_key=True, index=True)
    user_id = Column(String, nullable=True)
    date = Column(String, nullable=False)
    status = Column(String, default="Placed")
    total = Column(Float, nullable=False)
    delivery_json = Column(Text, nullable=True)
    items_json = Column(Text, nullable=True)
    cancelled_by = Column(String, nullable=True)
    cancel_reason = Column(Text, nullable=True)
    cancelled_at = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

class CartItem(Base):
    __tablename__ = "cart_items"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, index=True, nullable=False)
    product_id = Column(String, index=True, nullable=False)
    quantity = Column(Integer, default=1, nullable=False)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

class WishlistItem(Base):
    __tablename__ = "wishlist_items"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String, index=True, nullable=False)
    product_id = Column(String, index=True, nullable=False)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

class Coupon(Base):
    __tablename__ = "coupons"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String, unique=True, index=True, nullable=False)
    discount_percent = Column(Float, default=0.0)
    discount_type = Column(String, default="percent")  # 'none', 'flat' (direct Rs), or 'percent' (%)
    discount_value = Column(Float, default=0.0)        # Rs amount or %
    max_discount = Column(Float, default=0.0)          # Optional max Rs cap for percent discounts
    min_order = Column(Float, default=0.0)             # 0 for every order, or 300, 400 etc.
    usage_limit = Column(String, default="unlimited")  # 'once_per_user' or 'unlimited'
    used_by = Column(Text, default="[]")               # JSON list of usernames who redeemed it
    target = Column(String, default="everyone")        # 'everyone' or 'user'
    target_user = Column(String, nullable=True)        # username if target == 'user'
    description = Column(String, nullable=True)
    is_active = Column(Boolean, default=True)
    is_partner_code = Column(Boolean, default=False)
    partner_name = Column(String, default="")
    partner_shop_name = Column(String, default="")
    partner_phone = Column(String, default="")
    partner_city = Column(String, default="")
    partner_upi = Column(String, default="")
    offer_enabled = Column(Boolean, default=True)
    milestone_target = Column(Integer, default=20)
    milestone_reward_rupees = Column(Float, default=500.0)
    repeat_milestone = Column(Boolean, default=True)

class Location(Base):
    __tablename__ = "locations"

    id = Column(Integer, primary_key=True, index=True)
    city = Column(String, nullable=True)
    area = Column(String, nullable=True)
    pincode = Column(String, nullable=False)
    region = Column(String, default="Jalgaon")
    latitude = Column(Float, nullable=True, default=None)
    longitude = Column(Float, nullable=True, default=None)
    delivery_time = Column(String, default="Standard Delivery")
    delivery_charge = Column(Float, nullable=True, default=None)  # Custom grocery/kirana delivery fee for this location in INR
    food_delivery_charge = Column(Float, nullable=True, default=None)  # Optional per-location food/hotel delivery fee
    distance_km = Column(Float, nullable=True, default=None)      # Distance from store/hub in KM
    min_order_value = Column(Float, nullable=True, default=None)  # Optional per-location grocery minimum order amount
    food_min_order_value = Column(Float, nullable=True, default=None)  # Optional per-location food minimum order amount
    is_active = Column(Boolean, default=True)                     # True = Online for delivery, False = Temporarily Offline
    kirana_enabled = Column(Boolean, default=True)                # True = Dropzyy Direct / Kirana Mart active in this city
    parchi_enabled = Column(Boolean, default=True)                # True = Kirana Parchi uploads & orders active in this city
    grocery_slot_ids = Column(String, default="")                 # Empty = all enabled slots; or comma-separated 'morning,evening'

class Category(Base):
    __tablename__ = "categories"

    id = Column(Integer, primary_key=True, index=True)
    code = Column(String, unique=True, index=True, nullable=True)
    name = Column(String, nullable=False)
    icon = Column(String, nullable=True)
    created_by_supplier = Column(String, nullable=True)

class SupplierAvailability(Base):
    __tablename__ = "supplier_availability"

    id = Column(Integer, primary_key=True, index=True)
    supplier_user_id = Column(Integer, ForeignKey("users.id"), nullable=False, index=True)
    date = Column(String, nullable=False)          # Format: YYYY-MM-DD
    is_open = Column(Boolean, nullable=False, default=True)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.datetime.utcnow, onupdate=datetime.datetime.utcnow)

class SiteVisitor(Base):
    __tablename__ = "site_visitors"

    id = Column(Integer, primary_key=True, index=True)
    visitor_id = Column(String, index=True, nullable=True) # Unique client visitor session ID
    date = Column(String, index=True, nullable=False)      # Format: YYYY-MM-DD
    month = Column(String, index=True, nullable=False)     # Format: YYYY-MM
    year = Column(Integer, index=True, nullable=False)      # e.g. 2026
    page = Column(String, default="/")
    device = Column(String, default="Desktop")             # Mobile, Tablet, Desktop
    city = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

class DeliverySetting(Base):
    __tablename__ = "delivery_settings"

    id = Column(Integer, primary_key=True, index=True)
    free_delivery_threshold = Column(Float, default=300.0)   # Free delivery for orders above this value (e.g. ₹300)
    standard_delivery_fee = Column(Float, default=30.0)      # Delivery fee when below threshold or fixed (e.g. ₹30)
    is_free_delivery_enabled = Column(Boolean, default=True) # Whether threshold-based free delivery is enabled
    charge_type = Column(String, default="threshold")        # 'threshold', 'fixed', 'free', 'location', 'per_km'
    min_order_value = Column(Float, default=50.0)            # Minimum grocery/kirana order amount to proceed to checkout
    food_free_delivery_threshold = Column(Float, default=299.0) # Free food delivery threshold (e.g. ₹299)
    food_standard_delivery_fee = Column(Float, default=29.0)    # Food delivery fee below threshold / standard (e.g. ₹29)
    food_min_order_value = Column(Float, default=99.0)          # Minimum food/hotel order amount (independent of grocery)
    food_instant_delivery_enabled = Column(Boolean, default=True) # Food orders dispatch immediately (no grocery slots)
    description = Column(String, nullable=True)
    per_km_rate = Column(Float, default=10.0)                # Additional fee per KM (e.g. 10/km)
    base_km = Column(Float, default=2.0)                     # Base distance included in base fee (e.g. up to 2 KM)
    base_delivery_fee = Column(Float, default=20.0)          # Base fee for first base_km (e.g. 20)
    direct_mandi_open = Column(Boolean, default=True)        # Platform Dropzyy Direct Mandi Online/Offline
    parchi_enabled = Column(Boolean, default=True)           # Kirana Parchi Upload Online/Offline
    grocery_slots_enabled = Column(Boolean, default=True)    # Whether 3-slot checkout picker is active for Grocery/Parchi
    grocery_slots_allow_next_day = Column(Boolean, default=True) # Whether Tomorrow slots can be pre-booked
    grocery_slots_json = Column(Text, nullable=True)         # JSON array of 3 configurable grocery timing slots
    updated_at = Column(DateTime, default=datetime.datetime.utcnow, onupdate=datetime.datetime.utcnow)

class BlockedContact(Base):
    __tablename__ = "blocked_contacts"

    id = Column(Integer, primary_key=True, index=True)
    phone = Column(String, nullable=True, index=True)
    email = Column(String, nullable=True, index=True)
    reason = Column(String, nullable=True)
    blocked_by = Column(String, default="admin")
    created_at = Column(DateTime, default=datetime.datetime.utcnow)

class PushSubscription(Base):
    __tablename__ = "push_subscriptions"

    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(Integer, nullable=True)
    username = Column(String, nullable=True, index=True)
    role = Column(String, default="customer")  # admin, supplier, rider, customer
    endpoint = Column(Text, unique=True, index=True)
    p256dh = Column(Text, nullable=False)
    auth = Column(Text, nullable=False)
    user_agent = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.datetime.utcnow)


class WebsiteAnnouncement(Base):
    __tablename__ = "website_announcements"

    id = Column(Integer, primary_key=True, index=True)
    is_enabled = Column(Boolean, default=False)
    message = Column(String, default="")
    badge_text = Column(String, default="ANNOUNCEMENT")
    display_type = Column(String, default="scrolling") # 'scrolling' or 'static'
    color_theme = Column(String, default="emerald")    # 'emerald', 'amber', 'rose', 'indigo'
    updated_at = Column(DateTime, default=datetime.datetime.utcnow, onupdate=datetime.datetime.utcnow)


class ProductRating(Base):
    __tablename__ = "product_ratings"

    id = Column(Integer, primary_key=True, index=True)
    product_id = Column(String, index=True, nullable=False)
    user_id = Column(String, index=True, nullable=False)
    username = Column(String, nullable=True)
    reviewer_name = Column(String, default="Customer")
    rating = Column(Float, nullable=False)
    review = Column(Text, default="")
    verified_purchase = Column(Boolean, default=False)
    created_at = Column(String, nullable=False)
    updated_at = Column(String, nullable=False)


class WalletConfig(Base):
    __tablename__ = "wallet_configs"

    id = Column(Integer, primary_key=True, index=True)
    is_enabled = Column(Boolean, default=True)
    coins_per_rupee = Column(Integer, default=10)
    food_cashback_percent = Column(Float, default=5.0)
    food_max_rupees_per_order = Column(Float, default=25.0)
    kirana_cashback_percent = Column(Float, default=2.0)
    kirana_max_rupees_per_order = Column(Float, default=15.0)
    credit_only_after_delivered = Column(Boolean, default=True)
    exclude_deal_items = Column(Boolean, default=True)
    exclude_mandi_earn = Column(Boolean, default=True)
    min_order_value_redeem = Column(Float, default=199.0)
    max_redeem_percent = Column(Float, default=15.0)
    max_redeem_rupees_per_order = Column(Float, default=30.0)
    coin_expiry_days = Column(Integer, default=60)
    allow_stacking_with_coupon = Column(Boolean, default=False)
    signup_bonus_coins = Column(Integer, default=100)
    referral_bonus_coins = Column(Integer, default=200)
    auto_refund_on_cancel = Column(Boolean, default=True)
    allow_p2p_transfer = Column(Boolean, default=False)
    p2p_min_transfer_coins = Column(Integer, default=50)
    p2p_daily_limit_coins = Column(Integer, default=200)
    p2p_require_delivered_order = Column(Boolean, default=True)
    updated_at = Column(DateTime, default=datetime.datetime.utcnow, onupdate=datetime.datetime.utcnow)


class WalletRewardBucket(Base):
    __tablename__ = "wallet_reward_buckets"

    id = Column(Integer, primary_key=True, index=True)
    bucket_uid = Column(String, unique=True, index=True, nullable=False)
    user_key = Column(String, index=True, nullable=False)
    bucket_type = Column(String, default="earned")  # earned, promo, loose_change, transfer_in, signup_bonus
    coins_initial = Column(Integer, nullable=False, default=0)
    coins_remaining = Column(Integer, nullable=False, default=0)
    status = Column(String, index=True, default="active")  # pending, active, exhausted, expired, cancelled
    min_order_amount = Column(Float, default=0.0)  # 0 = global min_order_value_redeem; >0 = custom min e.g. 500
    is_transferable = Column(Boolean, default=False)
    expires_at = Column(String, nullable=True)
    source_order_id = Column(String, index=True, nullable=True)
    note = Column(Text, default="")
    created_by = Column(String, nullable=True)
    created_at = Column(String, nullable=False)


class WalletTransaction(Base):
    __tablename__ = "wallet_transactions"

    id = Column(Integer, primary_key=True, index=True)
    txn_id = Column(String, unique=True, index=True, nullable=False)
    user_key = Column(String, index=True, nullable=False)
    txn_type = Column(String, index=True, nullable=False)
    coins_delta = Column(Integer, nullable=False, default=0)
    rupees_value = Column(Float, nullable=False, default=0.0)
    status = Column(String, default="completed")  # completed, pending, void
    min_order_amount = Column(Float, default=0.0)
    order_id = Column(String, index=True, nullable=True)
    peer_user_key = Column(String, nullable=True)
    bucket_uid = Column(String, nullable=True)
    note = Column(Text, default="")
    actor = Column(String, nullable=True)
    created_at = Column(String, nullable=False)


class PartnerReferralClaim(Base):
    __tablename__ = "partner_referral_claims"

    id = Column(Integer, primary_key=True, index=True)
    claim_uid = Column(String, unique=True, index=True, nullable=False)
    partner_code = Column(String, index=True, nullable=False)
    customer_key = Column(String, index=True, nullable=False)
    customer_phone = Column(String, default="")
    customer_name = Column(String, default="")
    order_id = Column(String, index=True, nullable=False)
    status = Column(String, index=True, default="pending")  # pending, qualified, void
    created_at = Column(String, nullable=False)
    qualified_at = Column(String, nullable=True)


class PartnerWalletLedger(Base):
    __tablename__ = "partner_wallet_ledger"

    id = Column(Integer, primary_key=True, index=True)
    txn_id = Column(String, unique=True, index=True, nullable=False)
    partner_code = Column(String, index=True, nullable=False)
    partner_phone = Column(String, index=True, default="")
    txn_type = Column(String, index=True, nullable=False)  # MILESTONE_CREDIT, ADMIN_PAYOUT, ADMIN_CREDIT, ADMIN_DEBIT
    amount_rupees = Column(Float, nullable=False, default=0.0)
    milestone_number = Column(Integer, default=0)
    verified_count_at_txn = Column(Integer, default=0)
    note = Column(Text, default="")
    actor = Column(String, default="system")
    created_at = Column(String, nullable=False)
