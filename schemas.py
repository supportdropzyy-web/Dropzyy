"""
Dropzyy 1 - Pydantic Validation Schemas
"""
from typing import Optional, List, Union, Any, Dict
from pydantic import BaseModel, Field

# Auth Schemas
class SendOTPRequest(BaseModel):
    email: str

class VerifyOTPRequest(BaseModel):
    email: str
    otp: str

class ForgotPasswordOTPRequest(BaseModel):
    email: str

class ForgotPasswordResetRequest(BaseModel):
    email: str
    otp: str
    new_password: str = Field(..., min_length=6, description="Password must be at least 6 characters (characters, numbers and symbols allowed)")

class UserRegister(BaseModel):
    email: Optional[str] = None
    otp: Optional[str] = None
    password: str = Field(..., min_length=6, description="Password must be at least 6 characters (characters, numbers and symbols allowed)")
    full_name: str
    phone: Optional[str] = None
    username: Optional[str] = None
    role: Optional[str] = "customer" # 'customer', 'supplier', 'admin'
    supplier_company_name: Optional[str] = None
    city: Optional[str] = None
    region: Optional[str] = None
    store_type: Optional[str] = "restaurant" # 'restaurant', 'kirana', 'both'
    max_devices: Optional[int] = 1
    referred_by_code: Optional[str] = None

class UserLogin(BaseModel):
    username: Optional[str] = None
    email: Optional[str] = None
    password: str
    device_id: Optional[str] = None
    device_name: Optional[str] = None

class GoogleAuthRequest(BaseModel):
    id_token: str = Field(..., min_length=20, max_length=8192)
    phone: Optional[str] = Field(None, max_length=24)
    referred_by_code: Optional[str] = Field(None, max_length=64)
    city: Optional[str] = Field(None, max_length=80)
    device_id: Optional[str] = None
    device_name: Optional[str] = None

class GoogleCompleteOnboardingRequest(BaseModel):
    phone: str = Field(..., min_length=10, max_length=24)
    referred_by_code: Optional[str] = Field(None, max_length=64)
    full_name: Optional[str] = Field(None, max_length=120)
    city: Optional[str] = Field(None, max_length=80)

class GoogleAuthAdminConfigUpdate(BaseModel):
    firebase_web_api_key: str = Field("", max_length=256)
    google_web_client_id: Optional[str] = Field(None, max_length=256)

class UserResponse(BaseModel):
    id: int
    username: Optional[str] = None
    email: Optional[str] = None
    full_name: str
    role: str
    supplier_company_name: Optional[str] = None
    phone: Optional[str] = None
    street_address: Optional[str] = None
    city: Optional[str] = None
    region: Optional[str] = None
    store_type: Optional[str] = "restaurant"
    pincode: Optional[str] = None
    is_verified: Optional[bool] = True
    store_open: Optional[bool] = True
    open_time: Optional[str] = "08:00 AM"
    close_time: Optional[str] = "10:00 PM"
    banner_image: Optional[str] = None
    menu_card_image: Optional[str] = None
    telegram_chat_id: Optional[str] = None
    max_devices: Optional[int] = 1
    active_devices_count: Optional[int] = 0
    referred_by_code: Optional[str] = None
    auth_provider: Optional[str] = "password"
    needs_phone: Optional[bool] = False
    access_token: Optional[str] = None
    token_type: Optional[str] = "bearer"

    class Config:
        from_attributes = True

class AdminUserUpdate(BaseModel):
    username: Optional[str] = None
    full_name: Optional[str] = None
    role: Optional[str] = None # 'customer', 'supplier', 'admin'
    phone: Optional[str] = None
    supplier_company_name: Optional[str] = None
    street_address: Optional[str] = None
    city: Optional[str] = None
    region: Optional[str] = None
    store_type: Optional[str] = None
    pincode: Optional[str] = None
    banner_image: Optional[str] = None
    menu_card_image: Optional[str] = None
    store_open: Optional[bool] = None
    open_time: Optional[str] = None
    close_time: Optional[str] = None
    max_devices: Optional[int] = None

class SupplierDeviceLimitUpdate(BaseModel):
    max_devices: int

class SupplierDeviceSessionResponse(BaseModel):
    id: Optional[int] = None
    device_id: str
    device_name: Optional[str] = None
    ip_address: Optional[str] = None
    last_active_at: Optional[str] = None
    created_at: Optional[str] = None
    is_active: bool = True

class SupplierDeviceAccessInfo(BaseModel):
    user_id: int
    username: str
    full_name: str
    supplier_company_name: Optional[str] = None
    max_devices: int = 1
    active_devices_count: int = 0
    devices: List[SupplierDeviceSessionResponse] = []

class SupplierStoreImagesUpdate(BaseModel):
    user_id: Optional[int] = None
    username: Optional[str] = None
    banner_image: Optional[str] = None
    menu_card_image: Optional[str] = None

class SupplierTimingsUpdate(BaseModel):
    user_id: Optional[int] = None
    username: Optional[str] = None
    open_time: str
    close_time: str
    store_open: bool
    city: Optional[str] = None
    region: Optional[str] = None

class UserUpdateAddress(BaseModel):
    user_id: Optional[int] = None
    username: Optional[str] = None
    full_name: Optional[str] = None
    phone: Optional[str] = None
    street_address: Optional[str] = None
    city: Optional[str] = None
    region: Optional[str] = None
    pincode: Optional[str] = None

# Supplier Schemas
class SupplierCreate(BaseModel):
    name: str
    contact_person: Optional[str] = ""
    phone: Optional[str] = ""
    city: Optional[str] = ""

class SupplierResponse(BaseModel):
    id: int
    name: str
    contact_person: Optional[str]
    phone: Optional[str]
    city: Optional[str]

    class Config:
        from_attributes = True

# Product Schemas
class ProductCreate(BaseModel):
    title: str
    category: str
    price: float
    original_price: float
    unit: str
    image: str
    badge: Optional[str] = "Fresh Produce"
    discount: Optional[str] = "10% OFF"
    description: Optional[str] = ""
    nutrition: Optional[str] = ""
    supplier_name: Optional[str] = "Dropzyy"
    supplier_company_name: Optional[str] = None
    supplier_id: Optional[Union[int, str]] = None
    supplier_user_id: Optional[Union[str, int]] = None
    is_online: Optional[bool] = True
    in_stock: Optional[bool] = True
    stock_quantity: Optional[int] = 50
    show_stock_to_customer: Optional[bool] = True
    variants: Optional[List[Dict[str, Any]]] = None
    food_type: Optional[str] = None
    service_region: Optional[str] = "All"
    service_cities: Optional[str] = ""
    is_deal_item: Optional[bool] = False
    deal_min_order: Optional[float] = 200.0
    max_qty_per_order: Optional[int] = 1
    deal_frequency: Optional[str] = "daily"
    grocery_shelf: Optional[str] = ""
    shelf_priority: Optional[int] = 100
    mfg_date: Optional[str] = ""
    expiry_date: Optional[str] = ""

class ProductResponse(BaseModel):
    id: str
    title: str
    category: str
    price: float
    original_price: float
    unit: str
    rating: float = 0.0
    reviews_count: int = 0
    image: str
    badge: str = "Fresh"
    discount: str = "10% OFF"
    description: Optional[str] = ""
    nutrition: Optional[str] = ""
    supplier_name: Optional[str] = "Dropzyy"
    supplier_company_name: Optional[str] = None
    supplier_id: Optional[Union[int, str]] = None
    supplier_user_id: Optional[Union[str, int]] = None
    is_online: Optional[bool] = True
    in_stock: Optional[bool] = True
    stock_quantity: Optional[int] = 50
    show_stock_to_customer: Optional[bool] = True
    variants: Optional[List[Dict[str, Any]]] = None
    food_type: Optional[str] = None
    service_region: Optional[str] = "All"
    service_cities: Optional[str] = ""
    is_deal_item: Optional[bool] = False
    deal_min_order: Optional[float] = 200.0
    max_qty_per_order: Optional[int] = 1
    deal_frequency: Optional[str] = "daily"
    grocery_shelf: Optional[str] = ""
    shelf_priority: Optional[int] = 100
    mfg_date: Optional[str] = ""
    expiry_date: Optional[str] = ""

    class Config:
        from_attributes = True

# Order Schemas
class OrderCreate(BaseModel):
    id: str
    userId: Optional[str] = None
    date: str
    status: Optional[str] = "Placed"
    total: float
    delivery: Optional[dict] = None
    items: List[dict] = []

class OrderStatusUpdate(BaseModel):
    status: str
    cancelled_by: Optional[str] = None
    cancel_reason: Optional[str] = None
    cancelled_at: Optional[str] = None

class OrderCancelRequest(BaseModel):
    reason: Optional[str] = None
    cancelled_by: Optional[str] = None

class OrderResponse(BaseModel):
    id: str
    userId: Optional[str] = None
    date: str
    status: str
    total: Optional[float] = None
    delivery: Optional[dict] = None
    items: List[dict] = []
    cancelled_by: Optional[str] = None
    cancel_reason: Optional[str] = None
    cancelled_at: Optional[str] = None

    class Config:
        from_attributes = True

# Cart Schemas
class CartItemCreate(BaseModel):
    user_id: str
    product_id: str
    quantity: Optional[int] = 1

class CartItemUpdate(BaseModel):
    quantity: int

class CartItemResponse(BaseModel):
    id: int
    user_id: str
    product_id: str
    quantity: int

    class Config:
        from_attributes = True

# Wishlist Schemas
class WishlistToggle(BaseModel):
    user_id: str
    product_id: str

class WishlistResponse(BaseModel):
    id: int
    user_id: str
    product_id: str

    class Config:
        from_attributes = True

# Coupon Schemas
class CouponCreate(BaseModel):
    code: str
    discount_type: Optional[str] = "flat"  # "none", "flat" (direct Rs), or "percent" (%)
    discount_value: float = 0.0            # Rs discount or % discount
    discount_percent: Optional[float] = 0.0 # for backward compatibility
    max_discount: Optional[float] = 0.0    # optional Rs cap for percent discounts
    min_order: Optional[float] = 0.0       # 0 for every order, or 300, 400 etc.
    usage_limit: Optional[str] = "unlimited"  # "once_per_user" or "unlimited"
    target: Optional[str] = "everyone"     # "everyone" or "user"
    target_user: Optional[str] = ""
    description: Optional[str] = ""
    is_active: Optional[bool] = True

class CouponResponse(BaseModel):
    id: Union[int, str]
    code: str
    discount_type: Optional[str] = "percent"
    discount_value: Optional[float] = 0.0
    discount_percent: Optional[float] = 0.0
    max_discount: Optional[float] = 0.0
    min_order: Optional[float] = 0.0
    usage_limit: Optional[str] = "unlimited"
    used_by: Optional[List[str]] = []
    target: Optional[str] = "everyone"
    target_user: Optional[str] = ""
    description: Optional[str] = ""
    is_active: bool = True
    is_partner_code: Optional[bool] = False
    partner_shop_name: Optional[str] = ""
    offer_enabled: Optional[bool] = True

    class Config:
        from_attributes = True


class PartnerCodeCreate(BaseModel):
    code: str = Field(..., min_length=2, max_length=32)
    partner_name: str = Field(..., min_length=2, max_length=120)
    partner_shop_name: str = Field(..., min_length=2, max_length=150)
    partner_phone: Optional[str] = ""
    partner_city: Optional[str] = ""
    partner_upi: Optional[str] = ""
    discount_type: Optional[str] = "flat"  # "none", "flat", "percent"
    discount_value: Optional[float] = Field(0.0, ge=0.0, le=100000.0)
    max_discount: Optional[float] = Field(0.0, ge=0.0, le=100000.0)
    min_order: Optional[float] = Field(0.0, ge=0.0, le=100000.0)
    offer_enabled: Optional[bool] = True
    usage_limit: Optional[str] = "once_per_user"  # "once_per_user" or "unlimited"
    milestone_target: Optional[int] = Field(20, ge=1, le=10000)
    milestone_reward_rupees: Optional[float] = Field(500.0, ge=1.0, le=1000000.0)
    repeat_milestone: Optional[bool] = True
    is_active: Optional[bool] = True


class PartnerCodeUpdate(BaseModel):
    partner_name: Optional[str] = None
    partner_shop_name: Optional[str] = None
    partner_phone: Optional[str] = None
    partner_city: Optional[str] = None
    partner_upi: Optional[str] = None
    discount_type: Optional[str] = None
    discount_value: Optional[float] = Field(None, ge=0.0, le=100000.0)
    max_discount: Optional[float] = Field(None, ge=0.0, le=100000.0)
    min_order: Optional[float] = Field(None, ge=0.0, le=100000.0)
    offer_enabled: Optional[bool] = None
    usage_limit: Optional[str] = None
    milestone_target: Optional[int] = Field(None, ge=1, le=10000)
    milestone_reward_rupees: Optional[float] = Field(None, ge=1.0, le=1000000.0)
    repeat_milestone: Optional[bool] = None
    is_active: Optional[bool] = None


class PartnerWalletPayoutRequest(BaseModel):
    amount_rupees: float = Field(..., gt=0.0, le=1000000.0)
    action_type: str = "payout"  # "payout", "credit", "debit"
    note: Optional[str] = ""

# Location Schemas
class LocationCreate(BaseModel):
    city: str
    pincode: str
    region: Optional[str] = "Jalgaon"
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    delivery_time: Optional[str] = "Standard Delivery"
    delivery_charge: Optional[float] = None
    food_delivery_charge: Optional[float] = None
    distance_km: Optional[float] = None
    min_order_value: Optional[float] = None
    food_min_order_value: Optional[float] = None
    is_active: Optional[bool] = True
    kirana_enabled: Optional[bool] = True
    parchi_enabled: Optional[bool] = True
    grocery_slot_ids: Optional[str] = ""

class LocationUpdate(BaseModel):
    city: Optional[str] = None
    pincode: Optional[str] = None
    region: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    delivery_time: Optional[str] = None
    delivery_charge: Optional[float] = None
    food_delivery_charge: Optional[float] = None
    distance_km: Optional[float] = None
    min_order_value: Optional[float] = None
    food_min_order_value: Optional[float] = None
    is_active: Optional[bool] = None
    kirana_enabled: Optional[bool] = None
    parchi_enabled: Optional[bool] = None
    grocery_slot_ids: Optional[str] = None

class RegionServiceTogglesUpdate(BaseModel):
    region: str
    kirana_enabled: Optional[bool] = None
    parchi_enabled: Optional[bool] = None

class LocationResponse(BaseModel):
    id: Union[int, str]
    city: str
    pincode: str
    region: Optional[str] = "Jalgaon"
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    delivery_time: str
    delivery_charge: Optional[float] = None
    food_delivery_charge: Optional[float] = None
    distance_km: Optional[float] = None
    min_order_value: Optional[float] = None
    food_min_order_value: Optional[float] = None
    is_active: bool = True
    kirana_enabled: bool = True
    parchi_enabled: bool = True
    grocery_slot_ids: str = ""

    class Config:
        from_attributes = True

# Category Schemas
class CategoryCreate(BaseModel):
    code: str
    name: str
    icon: Optional[str] = "fa-solid fa-layer-group"
    created_by_supplier: Optional[str] = None

class CategoryResponse(BaseModel):
    id: int
    code: str
    name: str
    icon: str
    created_by_supplier: Optional[str] = None

    class Config:
        from_attributes = True

# Refund Claim Schemas
class RefundClaimCreate(BaseModel):
    email: str
    order_id: str
    reason: str
    upi_id: Optional[str] = None
    details: str

class RefundClaimResponse(BaseModel):
    id: str
    email: str
    order_id: str
    reason: str
    upi_id: Optional[str] = None
    details: str
    status: str

    class Config:
        from_attributes = True

# Supplier Availability Calendar Schemas
class SupplierAvailabilitySet(BaseModel):
    supplier_user_id: int
    date: str          # YYYY-MM-DD
    is_open: bool

class SupplierAvailabilityResponse(BaseModel):
    id: int
    supplier_user_id: int
    date: str
    is_open: bool

    class Config:
        from_attributes = True

# Visitor Analytics Schemas
class VisitorRecordRequest(BaseModel):
    visitor_id: Optional[str] = None
    page: Optional[str] = "/"
    device: Optional[str] = "Desktop"
    city: Optional[str] = None

class VisitorRecordResponse(BaseModel):
    status: str
    date: str
    visitor_id: Optional[str] = None

# Delivery & Free Shipping Settings Schemas
class DeliverySettingsUpdate(BaseModel):
    free_delivery_threshold: float = 300.0
    standard_delivery_fee: float = 30.0
    is_free_delivery_enabled: bool = True
    charge_type: str = "threshold" # 'threshold', 'fixed', 'free', 'location', 'per_km'
    min_order_value: float = 50.0
    food_free_delivery_threshold: float = 299.0
    food_standard_delivery_fee: float = 29.0
    food_min_order_value: float = 99.0
    food_instant_delivery_enabled: bool = True
    description: Optional[str] = None
    per_km_rate: Optional[float] = 10.0
    base_km: Optional[float] = 2.0
    base_delivery_fee: Optional[float] = 20.0
    direct_mandi_open: Optional[bool] = None
    parchi_enabled: Optional[bool] = None

class PlatformTogglesUpdate(BaseModel):
    direct_mandi_open: Optional[bool] = None
    parchi_enabled: Optional[bool] = None

class GrocerySlotConfigItem(BaseModel):
    id: str
    label: str
    start_time: str
    end_time: str
    cutoff_mins: int = 30
    cutoff_time: Optional[str] = None
    enabled: bool = True
    max_orders: int = 0
    display_window: Optional[str] = None

class GrocerySlotsConfigUpdate(BaseModel):
    grocery_slots_enabled: bool = True
    grocery_slots_allow_next_day: bool = True
    grocery_slots: List[GrocerySlotConfigItem]

class DeliverySettingsResponse(BaseModel):
    id: Optional[int] = 1
    free_delivery_threshold: float = 300.0
    standard_delivery_fee: float = 30.0
    is_free_delivery_enabled: bool = True
    charge_type: str = "threshold"
    min_order_value: float = 50.0
    food_free_delivery_threshold: float = 299.0
    food_standard_delivery_fee: float = 29.0
    food_min_order_value: float = 99.0
    food_instant_delivery_enabled: bool = True
    description: Optional[str] = None
    per_km_rate: Optional[float] = 10.0
    base_km: Optional[float] = 2.0
    base_delivery_fee: Optional[float] = 20.0
    direct_mandi_open: bool = True
    parchi_enabled: bool = True
    grocery_slots_enabled: bool = True
    grocery_slots_allow_next_day: bool = True
    grocery_slots: Optional[List[Dict[str, Any]]] = None
    updated_at: Optional[str] = None

    class Config:
        from_attributes = True



# Web Push Notification Schemas
class PushSubscriptionKeys(BaseModel):
    p256dh: str
    auth: str

class PushBroadcastPayload(BaseModel):
    title: str
    body: str
    target_role: Optional[str] = "all"
    target_username: Optional[str] = None
    url: Optional[str] = "/"
    image: Optional[str] = None

class PushSubscriptionCreate(BaseModel):
    endpoint: str
    keys: PushSubscriptionKeys
    role: Optional[str] = "customer"
    username: Optional[str] = None


# Website Broadcast Announcement Notice Schemas
class AnnouncementResponse(BaseModel):
    is_enabled: bool = False
    message: str = ""
    badge_text: str = "ANNOUNCEMENT"
    display_type: str = "scrolling" # 'scrolling' or 'static'
    color_theme: str = "emerald"    # 'emerald', 'amber', 'rose', 'indigo'
    updated_at: Optional[str] = None

    class Config:
        from_attributes = True

class AnnouncementUpdate(BaseModel):
    is_enabled: bool = False
    message: str = ""
    badge_text: Optional[str] = "ANNOUNCEMENT"
    display_type: Optional[str] = "scrolling"
    color_theme: Optional[str] = "emerald"


class ChangePasswordRequest(BaseModel):
    current_password: str
    new_password: str


class ProductRatingSubmit(BaseModel):
    rating: float = Field(..., ge=1.0, le=5.0)
    review: Optional[str] = ""


class ProductRatingEntry(BaseModel):
    id: str
    product_id: str
    user_id: str
    username: Optional[str] = None
    reviewer_name: str = "Customer"
    rating: float
    review: str = ""
    verified_purchase: bool = False
    created_at: Optional[str] = None
    updated_at: Optional[str] = None


class ProductRatingsSummaryResponse(BaseModel):
    product_id: str
    average_rating: float = 0.0
    reviews_count: int = 0
    breakdown: Dict[str, int] = {"5": 0, "4": 0, "3": 0, "2": 0, "1": 0}
    user_rating: Optional[ProductRatingEntry] = None
    ratings: List[ProductRatingEntry] = []


# ==============================================================================
# DROPZYY COINS & WALLET SCHEMAS
# ==============================================================================
class WalletConfigUpdate(BaseModel):
    is_enabled: bool = True
    coins_per_rupee: int = Field(10, ge=1, le=100)
    food_cashback_percent: float = Field(5.0, ge=0.0, le=50.0)
    food_max_rupees_per_order: float = Field(25.0, ge=0.0, le=1000.0)
    kirana_cashback_percent: float = Field(2.0, ge=0.0, le=50.0)
    kirana_max_rupees_per_order: float = Field(15.0, ge=0.0, le=1000.0)
    credit_only_after_delivered: bool = True
    exclude_deal_items: bool = True
    exclude_mandi_earn: bool = True
    min_order_value_redeem: float = Field(199.0, ge=0.0, le=10000.0)
    max_redeem_percent: float = Field(15.0, ge=0.0, le=100.0)
    max_redeem_rupees_per_order: float = Field(30.0, ge=0.0, le=5000.0)
    coin_expiry_days: int = Field(60, ge=1, le=730)
    allow_stacking_with_coupon: bool = False
    signup_bonus_coins: int = Field(100, ge=0, le=5000)
    referral_bonus_coins: int = Field(200, ge=0, le=5000)
    auto_refund_on_cancel: bool = True
    allow_p2p_transfer: bool = False
    p2p_min_transfer_coins: int = Field(50, ge=1, le=10000)
    p2p_daily_limit_coins: int = Field(200, ge=1, le=50000)
    p2p_require_delivered_order: bool = True


class WalletConfigResponse(WalletConfigUpdate):
    updated_at: Optional[str] = None


class WalletQuoteRequest(BaseModel):
    subtotal: float = 0.0
    regular_subtotal: float = 0.0
    has_coupon: bool = False
    use_wallet_coins: bool = False
    items: Optional[List[Dict[str, Any]]] = None


class WalletTransferRequest(BaseModel):
    recipient_identifier: str
    coins: int = Field(..., ge=1, le=50000)
    note: Optional[str] = ""


class AdminWalletSendRequest(BaseModel):
    target_mode: str = "specific_user"  # specific_user, inactive_15d, all_customers
    target_username: Optional[str] = None
    coins: int = Field(..., ge=1, le=100000)
    action_type: str = "promo"  # promo, loose_change, debit
    min_order_amount: float = Field(0.0, ge=0.0, le=50000.0)
    expiry_days: Optional[int] = Field(None, ge=1, le=730)
    reason: Optional[str] = ""
    send_push: bool = False


class SelfDeleteAccountRequest(BaseModel):
    password: Optional[str] = Field(None, max_length=128)
    google_id_token: Optional[str] = Field(None, max_length=8192)
    identifier: Optional[str] = Field(None, max_length=128)
    reason: Optional[str] = Field("", max_length=240)


class FlashSaleConfigUpdate(BaseModel):
    enabled: bool = False
    title: str = Field("DROPZYY BIG KIRANA SALE", max_length=100)
    badge_text: str = Field("LIMITED TIME FLASH SALE", max_length=60)
    subtitle: str = Field("Up to 60% OFF on daily essentials — grab before timer ends!", max_length=220)
    cta_label: str = Field("Shop Flash Deals", max_length=40)
    discount_highlight: str = Field("UP TO 60% OFF", max_length=32)
    target_shelf: str = Field("grab_or_gone", max_length=60)
    theme: str = Field("royal_gold", max_length=32)
    start_at: Optional[str] = None
    end_at: Optional[str] = None
    show_in_ticker: bool = True
    show_on_hero: bool = True
    show_on_grab_shelf: bool = True


class BudgetOfferTierItem(BaseModel):
    label: str = Field("UNDER", max_length=16)
    max_price: int = Field(..., ge=1, le=50000)
    theme: str = Field("yellow", max_length=24)


class BudgetOffersConfigUpdate(BaseModel):
    enabled: bool = True
    band_mode: str = Field("cumulative", max_length=24)
    tiers: List[BudgetOfferTierItem] = Field(default_factory=list, max_length=5)


class BulkPriceAdjustRequest(BaseModel):
    scope: str = Field("category", max_length=32)  # all_items | all_grocery | all_food | category
    category: Optional[str] = Field(None, max_length=80)
    store_scope: str = Field("all", max_length=120)
    action: str = Field("increase", max_length=24)  # increase | discount
    unit: str = Field("percent", max_length=16)  # percent | rupees
    value: float = Field(..., gt=0.0, le=50000.0)
    round_rupee: bool = True
    adjust_mrp_if_exceeded: bool = True
    include_offline: bool = False


class CommissionConfigUpdate(BaseModel):
    profit_percent: float = Field(5.0, ge=0.1, le=90.0)
    calc_basis: str = Field("percent_of_total", max_length=32)
    order_scope: str = Field("active", max_length=32)
    store_scope: str = Field("all", max_length=32)

