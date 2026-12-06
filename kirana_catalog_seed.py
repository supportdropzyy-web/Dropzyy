"""
Seed catalog containing all 107 handwritten notebook Kirana items uploaded by Dropzyy Admin
(Items #1 through #107: Detergents, Dishwash, Soaps, Repellents, Hair Oils, Toothpaste,
Shampoos, Honey, Lotions, Pickles, Biscuits, Noodles/Oats, Dry Fruits, Papad & Rice).
"""
import datetime
from sqlalchemy.orm import Session
import models

_IMG_MAP = {
    "detergent": "https://images.unsplash.com/photo-1582735689369-4fe89db7114c?auto=format&fit=crop&w=500&q=80",
    "liquid_wash": "https://images.unsplash.com/photo-1585421514284-efb74c2b69ba?auto=format&fit=crop&w=500&q=80",
    "dishwash": "https://images.unsplash.com/photo-1563453392212-326f5e854473?auto=format&fit=crop&w=500&q=80",
    "floor_clean": "https://images.unsplash.com/photo-1584820927498-cfe5211fd8bf?auto=format&fit=crop&w=500&q=80",
    "soap": "https://images.unsplash.com/photo-1600857544200-b2f666a9a2ec?auto=format&fit=crop&w=500&q=80",
    "repellent": "https://images.unsplash.com/photo-1583947215259-38e31be8751f?auto=format&fit=crop&w=500&q=80",
    "talc": "https://images.unsplash.com/photo-1556228720-195a672e8a03?auto=format&fit=crop&w=500&q=80",
    "hairoil": "https://images.unsplash.com/photo-1608248597279-f99d160bfcbc?auto=format&fit=crop&w=500&q=80",
    "toothpaste": "https://images.unsplash.com/photo-1559591937-abc50304f755?auto=format&fit=crop&w=500&q=80",
    "shampoo": "https://images.unsplash.com/photo-1535585209827-a15fcdbc4c2d?auto=format&fit=crop&w=500&q=80",
    "honey": "https://images.unsplash.com/photo-1587049352846-4a222e784d38?auto=format&fit=crop&w=500&q=80",
    "lotion": "https://images.unsplash.com/photo-1620916566398-39f1143ab7be?auto=format&fit=crop&w=500&q=80",
    "pickle": "https://images.unsplash.com/photo-1596040033229-a9821ebd058d?auto=format&fit=crop&w=500&q=80",
    "biscuit": "https://images.unsplash.com/photo-1558961363-fa8fdf82db35?auto=format&fit=crop&w=500&q=80",
    "cookies": "https://images.unsplash.com/photo-1499636136210-6f4ee915583e?auto=format&fit=crop&w=500&q=80",
    "flour": "https://images.unsplash.com/photo-1574323347407-f5e1ad6d020b?auto=format&fit=crop&w=500&q=80",
    "noodles": "https://images.unsplash.com/photo-1612927601601-6638404737ce?auto=format&fit=crop&w=500&q=80",
    "oats": "https://images.unsplash.com/photo-1517673400267-0251440c45dc?auto=format&fit=crop&w=500&q=80",
    "cashew": "https://images.unsplash.com/photo-1509912760195-4f6cfd8cce2c?auto=format&fit=crop&w=500&q=80",
    "almond": "https://images.unsplash.com/photo-1508061253366-f7da158b6d46?auto=format&fit=crop&w=500&q=80",
    "raisin": "https://images.unsplash.com/photo-1596591868231-05e908752cc9?auto=format&fit=crop&w=500&q=80",
    "pistachio": "https://images.unsplash.com/photo-1525351326368-efbb5cb6814d?auto=format&fit=crop&w=500&q=80",
    "dates": "https://images.unsplash.com/photo-1607623814075-e51df1bdc82f?auto=format&fit=crop&w=500&q=80",
    "walnut": "https://images.unsplash.com/photo-1563636619-e9143da7973b?auto=format&fit=crop&w=500&q=80",
    "makhana": "https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=500&q=80",
    "papad": "https://images.unsplash.com/photo-1601050690597-df0568f70950?auto=format&fit=crop&w=500&q=80",
    "rice": "https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=500&q=80",
}

def _disc_pct(price: float, mrp: float) -> str:
    if mrp <= price or mrp <= 0:
        return "Best Value"
    pct = max(1, int(round(((mrp - price) / mrp) * 100)))
    return f"{pct}% OFF"

# Tuple: (num, title, category, unit, mrp, price, img_key, shelf, priority, badge)
_RAW_ITEMS = [
    # Page 1: Detergents & Household Cleaning (#1-#19)
    (1, "Rin Detergent Powder (5 kg)", "cleaning", "5 kg", 565, 499, "detergent", "top_picks", 2, "Mandi Saver"),
    (2, "Tide Detergent Powder Jasmine & Rose (8 kg)", "cleaning", "8 kg", 1049, 899, "detergent", "", 100, "Mega Pack"),
    (3, "Tide Detergent Powder Lemon & Mint (8 kg)", "cleaning", "8 kg", 1049, 899, "detergent", "", 100, "Mega Pack"),
    (4, "Tide Detergent Powder Lemon & Mint (6 kg)", "cleaning", "6 kg", 815, 710, "detergent", "", 100, "Family Pack"),
    (5, "Surf Excel Easy Wash Powder (5 kg)", "cleaning", "5 kg", 780, 665, "detergent", "top_picks", 4, "Bestseller"),
    (6, "Surf Excel Easy Wash Powder (7 kg)", "cleaning", "7 kg", 880, 725, "detergent", "grab_or_gone", 3, "Value Saver"),
    (7, "Tide Detergent Powder Jasmine & Rose (3 kg)", "cleaning", "3 kg", 299, 265, "detergent", "", 100, "Fresh Wash"),
    (8, "Active Wheel Detergent Powder (2 kg)", "cleaning", "2 kg", 156, 139, "detergent", "", 100, "Daily Saver"),
    (9, "Comfort Fabric Conditioner Lily Fresh", "cleaning", "860 ml", 245, 215, "liquid_wash", "", 100, "Long Fragrance"),
    (10, "Comfort Fabric Conditioner Morning Fresh", "cleaning", "860 ml", 245, 215, "liquid_wash", "", 100, "Soft Care"),
    (11, "Vim Lemon Dishwash Gel (3 L)", "cleaning", "3 Litre", 545, 469, "dishwash", "grab_or_gone", 4, "Super Saver"),
    (12, "Vim Lemon Dishwash Gel (750 ml)", "cleaning", "750 ml", 199, 175, "dishwash", "", 100, "Sparkling Clean"),
    (13, "Vim Floor Cleaner (1.8 L)", "cleaning", "1.8 Litre", 375, 319, "floor_clean", "", 100, "Home Care"),
    (14, "Ariel Matic Front Load Liquid Detergent", "cleaning", "900 g", 179, 155, "liquid_wash", "", 100, "Front Load"),
    (15, "Ariel Matic Top Load Liquid Detergent", "cleaning", "900 g", 159, 138, "liquid_wash", "grab_or_gone", 6, "Top Load"),
    (16, "Wheel Active Detergent Powder (4 kg)", "cleaning", "4 kg", 300, 265, "detergent", "", 100, "Mandi Pack"),
    (17, "My Home Surface Floor Cleaner", "cleaning", "500 ml", 109, 89, "floor_clean", "", 100, "Fresh Pine"),
    (18, "Rin Ala Fabric Whitener / Ala Bleach", "cleaning", "500 ml", 90, 79, "liquid_wash", "", 100, "Stain Remover"),
    (19, "Patanjali Aloe Vera Kanti Body Cleanser", "personal_care", "150 g x 4", 132, 118, "soap", "", 100, "Ayurvedic"),

    # Page 2: Bath Soaps (#20-#29)
    (20, "Patanjali Neem Kanti Body Cleanser", "personal_care", "150 g x 4", 135, 120, "soap", "", 100, "Herbal Care"),
    (21, "Godrej No. 1 Sandal & Turmeric Soap", "personal_care", "600 g Pack", 190, 165, "soap", "", 100, "Value Pack"),
    (22, "Santoor Sandal & Turmeric Soap (125g x 4)", "personal_care", "125 g x 4", 209, 179, "soap", "top_picks", 6, "Classic Glow"),
    (23, "Santoor Sandal & Turmeric Soap (150g x 5)", "personal_care", "150 g x 5", 340, 289, "soap", "", 100, "Super Saver"),
    (24, "Santoor Lime & Aloe Vera Soap Pack", "personal_care", "150 g x 4", 205, 175, "soap", "", 100, "Cooling Lime"),
    (25, "Godrej Cinthol Lime Deo Soap (4+1 Free)", "personal_care", "Buy 4 Get 1 Free", 330, 279, "soap", "grab_or_gone", 5, "Buy 4 Get 1 Free"),
    (26, "Lux Radiant Glow Soap (Buy 4 Get 1 Free)", "personal_care", "Buy 4 Get 1 Free", 345, 295, "soap", "", 100, "Buy 4 Get 1 Free"),
    (27, "Lux Rose & Vitamin E Soap Pack", "personal_care", "100 g x 5", 130, 115, "soap", "", 100, "Vitamin E"),
    (28, "Pears Original Glycerin Soap (4+1 Free)", "personal_care", "4+1 Free Pack", 401, 339, "soap", "grab_or_gone", 7, "Pure Glycerin"),
    (29, "Pears Pure & Gentle Soap Bar (125g x 3)", "personal_care", "125 g x 3", 211, 185, "soap", "", 100, "Gentle Care"),

    # Page 3: Ayurvedic Soap, Repellents, Hair Oil & Toothpaste (#30-#42)
    (30, "Medimix Ayurvedic Classic Soap Pack", "personal_care", "150 g x 4", 365, 315, "soap", "", 100, "18 Herbs"),
    (31, "Surf Excel Detergent Saver Pack (200g x 4)", "cleaning", "200 g x 4", 135, 119, "detergent", "", 100, "Combo Pack"),
    (32, "Good Knight Gold Flash Refill (45ml x 4)", "cleaning", "180 ml (45ml x 4)", 355, 299, "repellent", "", 100, "4-Unit Pack"),
    (33, "Good Knight Liquid Refill + Machine Combo", "cleaning", "1 Machine + Refill", 199, 169, "repellent", "", 100, "Starter Combo"),
    (34, "Ponds Dreamflower Talcum Powder", "personal_care", "300 g", 365, 309, "talc", "", 100, "Fragrant Talc"),
    (35, "Parachute 100% Pure Coconut Hair Oil", "personal_care", "600 ml", 349, 299, "hairoil", "top_picks", 3, "100% Pure"),
    (36, "Parachute Jasmine Non-Sticky Hair Oil", "personal_care", "500 ml", 418, 349, "hairoil", "", 100, "Jasmine Shine"),
    (37, "Parachute Advansed Aloe Vera Gold Hair Oil", "personal_care", "400 ml", 375, 315, "hairoil", "", 100, "Silky Soft"),
    (38, "Dabur Almond Hair Oil (485ml + 95ml Free)", "personal_care", "580 ml Pack", 309, 255, "hairoil", "grab_or_gone", 8, "+95ml Free"),
    (39, "Dabur Babool Toothpaste", "personal_care", "350 g", 131, 115, "toothpaste", "", 100, "Herbal Fresh"),
    (40, "Colgate Visible White Toothpaste", "personal_care", "220 g", 390, 329, "toothpaste", "", 100, "Whitening"),
    (41, "Patanjali Dant Kanti Toothpaste (500 g)", "personal_care", "500 g", 249, 219, "toothpaste", "top_picks", 8, "Ayurvedic Care"),
    (42, "Sensodyne Fresh Mint Toothpaste", "personal_care", "300 g", 470, 399, "toothpaste", "", 100, "Sensitivity Care"),

    # Page 4: Toothpaste, Shampoos, Honey & Lotions (#43-#54)
    (43, "Colgate Strong Teeth Toothpaste (500 g)", "personal_care", "500 g", 310, 265, "toothpaste", "top_picks", 9, "Family Pack"),
    (44, "Sensodyne Fresh Gel Toothpaste", "personal_care", "300 g", 470, 399, "toothpaste", "", 100, "Cooling Gel"),
    (45, "Hair & Care Almond Vitamin E & B5 Oil", "personal_care", "500 ml", 240, 199, "hairoil", "", 100, "Damage Repair"),
    (46, "Dabur Amla Hair Oil", "personal_care", "550 ml", 300, 255, "hairoil", "", 100, "Strong Hair"),
    (47, "Sunsilk Thick & Long Shampoo", "personal_care", "350 ml", 385, 319, "shampoo", "", 100, "Keratin Care"),
    (48, "Clinic Plus Strong & Long Shampoo (355 ml)", "personal_care", "355 ml", 350, 289, "shampoo", "", 100, "Milk Protein"),
    (49, "Clinic Plus Strong & Long Shampoo (650 ml)", "personal_care", "650 ml", 760, 599, "shampoo", "grab_or_gone", 1, "Mega Bottle"),
    (50, "Ponds Magic Freshness Talcum Powder", "personal_care", "400 g", 459, 385, "talc", "", 100, "Cool Talc"),
    (51, "Dabur Pure Honey (650 g)", "staples", "650 g", 315, 275, "honey", "", 100, "100% Pure"),
    (52, "Dabur Pure Honey (1.2 kg Mega Jar)", "staples", "1.2 kg", 491, 419, "honey", "top_picks", 7, "NMR Tested"),
    (53, "Vaseline Deep Moisture Non-Sticky Lotion", "personal_care", "400 ml", 580, 469, "lotion", "", 100, "48h Moisture"),
    (54, "Joy Honey & Almonds Body Lotion", "personal_care", "400 ml", 495, 389, "lotion", "grab_or_gone", 2, "Winter Essential"),

    # Page 5: Body Lotions, Pickles & Biscuits (#55-#66)
    (55, "Vaseline Cocoa Glow Non-Sticky Lotion", "personal_care", "400 ml", 640, 515, "lotion", "", 100, "Rich Glow"),
    (56, "Ponds Bright Beauty Body Lotion", "personal_care", "400 ml", 620, 499, "lotion", "", 100, "Silky Skin"),
    (57, "Rambandhu Mango Pickle Chief Choice (5 kg)", "oil", "5 kg", 690, 589, "pickle", "", 100, "Bulk Achar"),
    (58, "Suswad Mango Pickle (5 kg)", "oil", "5 kg", 460, 395, "pickle", "", 100, "Homestyle"),
    (59, "Kamdhenu Mango Pickle (2 kg)", "oil", "2 kg", 293, 255, "pickle", "", 100, "Traditional"),
    (60, "Rambandhu Mango Pickle (1 kg)", "oil", "1 kg", 280, 239, "pickle", "top_picks", 10, "Maharashtrian Taste"),
    (61, "Suruchi Sweet (God) Mango Pickle (1 kg)", "oil", "1 kg", 227, 195, "pickle", "", 100, "Sweet & Tangy"),
    (62, "Rambandhu Sweet Lime Pickle (1 kg)", "oil", "1 kg", 280, 239, "pickle", "", 100, "Sweet Lime"),
    (63, "Rambandhu Mixed Lime Pickle (1 kg)", "oil", "1 kg", 280, 239, "pickle", "", 100, "Chatpata Mix"),
    (64, "Parle 20-20 Gold Cookies (936 g)", "snacks", "936 g", 285, 245, "cookies", "", 100, "Rich Butter"),
    (65, "Sunfeast Marie Light Biscuit (924 g)", "snacks", "924 g", 150, 129, "biscuit", "", 100, "Tea Time"),
    (66, "Patanjali Doodh Biscuit (800 g)", "snacks", "800 g", 125, 109, "biscuit", "", 100, "Atta Milk"),

    # Page 6: Biscuits & Cookies (#67-#78)
    (67, "Parle-G Gold Biscuits (1 kg)", "snacks", "1 kg", 160, 139, "biscuit", "top_picks", 5, "India Favorite"),
    (68, "Parle-G Gluco Biscuits (800 g)", "snacks", "800 g", 100, 88, "biscuit", "", 100, "Classic Gluco"),
    (69, "Parle Monaco Classic Regular Salted", "snacks", "696 g", 135, 118, "biscuit", "", 100, "Light & Salty"),
    (70, "Parle Krackjack Sweet & Salty Biscuits", "snacks", "765.6 g", 135, 118, "biscuit", "", 100, "Crispy Crunch"),
    (71, "Britannia Marie Gold Biscuits (1 kg)", "snacks", "1 kg", 150, 129, "biscuit", "", 100, "Crisp & Light"),
    (72, "Sunfeast Dark Fantasy Bourbon (450 g)", "snacks", "450 g", 142, 119, "cookies", "", 100, "Choco Creme"),
    (73, "Britannia The Original Bourbon (500 g)", "snacks", "500 g", 140, 118, "cookies", "", 100, "Real Choco"),
    (74, "Parle 20-20 Gold Cookies (561.6 g)", "snacks", "561.6 g", 170, 145, "cookies", "", 100, "Cashew Butter"),
    (75, "Britannia NutriChoice Biscuits (960 g)", "snacks", "960 g", 220, 189, "biscuit", "", 100, "High Fiber"),
    (76, "Parle Marie Biscuits (800 g)", "snacks", "800 g", 205, 175, "biscuit", "", 100, "Light Tea Biscuit"),
    (77, "Sundar Super Coconut Cookies (600 g)", "snacks", "600 g", 95, 82, "cookies", "", 100, "Coconut Crunch"),
    (78, "Sundar Super Coconut Cookies (1 kg)", "snacks", "1 kg", 160, 135, "cookies", "", 100, "Family Cookie"),

    # Page 7: Snacks, Noodles, Oats, Wheat & Dry Fruits (#79-#94)
    (79, "Britannia 50-50 Maska Chaska (300 g)", "snacks", "300 g", 100, 86, "biscuit", "", 100, "Buttery Herbs"),
    (80, "Sunfeast Mom's Magic Cashew & Almond", "snacks", "510 g", 130, 110, "cookies", "", 100, "Roasted Nuts"),
    (81, "Cornflour Fine Kitchen Pack (1 kg)", "staples", "1 kg", 95, 82, "flour", "", 100, "Pure Cooking"),
    (82, "Hakka Noodles Family Pack (1 kg)", "snacks", "1 kg", 120, 99, "noodles", "", 100, "Non-Sticky"),
    (83, "Kellogg's Oats Jumbo Pack (1.5 kg)", "staples", "1.5 kg", 335, 279, "oats", "", 100, "Healthy Breakfast"),
    (84, "Aarambh Rolled Oats (1 kg)", "staples", "1 kg", 250, 209, "oats", "", 100, "Wholegrain"),
    (85, "Saffola Oats (1 kg + 300 g Free)", "staples", "1.3 kg Pack", 252, 205, "oats", "grab_or_gone", 9, "+300g Free"),
    (86, "Nestle Maggi Masala Noodles (6 Pack)", "snacks", "6 Pack", 90, 84, "noodles", "", 100, "Quick Snack"),
    (87, "Sharbati Wheat Jadoo Premium (5 kg)", "staples", "5 kg", 240, 210, "flour", "", 100, "Sharbati Grain"),
    (88, "Kushival Kaju W400 Whole Cashews", "snacks", "250 g", 410, 349, "cashew", "", 100, "Grade W400"),
    (89, "Kushival Kaju W320 Jumbo Cashews", "snacks", "250 g", 435, 369, "cashew", "", 100, "Grade W320"),
    (90, "Kushival Kaju W240 Premium Cashews", "snacks", "250 g", 475, 399, "cashew", "top_picks", 11, "Grade W240"),
    (91, "Kushival Kaju W180 King Size Cashews", "snacks", "250 g", 680, 569, "cashew", "grab_or_gone", 10, "King Size W180"),
    (92, "Big California Badam (Almonds)", "snacks", "250 g", 500, 419, "almond", "", 100, "Big Size"),
    (93, "Kharwal Black Manuka Raisins", "snacks", "250 g", 190, 159, "raisin", "", 100, "Fresh Crop"),
    (94, "Kharwal Black Seedless Manuka", "snacks", "250 g", 200, 169, "raisin", "", 100, "Seedless"),

    # Page 8: Dry Fruits, Papad & Rice (#95-#107)
    (95, "Yunay Salted Pista (Pistachios)", "snacks", "250 g", 650, 549, "pistachio", "", 100, "Roasted Salted"),
    (96, "Kaveri Kimia Dates (500 g)", "snacks", "500 g", 350, 289, "dates", "", 100, "Soft Kimia"),
    (97, "Cluster Walnut Magaj (Akhrot Kernels)", "snacks", "250 g", 550, 459, "walnut", "", 100, "Fresh Kernels"),
    (98, "Omex Akha Walnut (Whole In-Shell)", "snacks", "500 g", 600, 499, "walnut", "", 100, "Thin Shell"),
    (99, "Rajbhog Phool Makhana (250 g)", "snacks", "250 g", 600, 499, "makhana", "", 100, "Jumbo Pops"),
    (100, "Soni Kharik Powder (Dry Dates 500 g)", "staples", "500 g", 325, 275, "dates", "", 100, "Immunity Rich"),
    (101, "Soni Shingada Atta (Upvas Flour 200 g)", "staples", "200 g", 100, 85, "flour", "", 100, "Fasting Special"),
    (102, "Udad Lasun-Mirchi Papad (500 g)", "snacks", "500 g", 170, 145, "papad", "", 100, "Spicy Homemade"),
    (103, "Rajbhog Basmati Rice Packing (1 kg)", "staples", "1 kg", 145, 125, "rice", "", 100, "Aged Basmati"),
    (104, "Rajbhog Basmati Rice Packing (5 kg)", "staples", "5 kg", 650, 565, "rice", "top_picks", 1, "Mandi Best"),
    (105, "Classic Kolam Rice (5 kg)", "staples", "5 kg", 400, 355, "rice", "", 100, "Daily Steamed Rice"),
    (106, "Indrayani Fragrant Rice (5 kg)", "staples", "5 kg", 440, 389, "rice", "", 100, "Maharashtra Special"),
    (107, "H.M.T Kolam Rice (5 kg)", "staples", "5 kg", 420, 369, "rice", "", 100, "Aged HMT Kolam"),
]

KIRANA_NOTEBOOK_PRODUCTS_107 = [
    {
        "id": f"km_{num:03d}",
        "title": title,
        "category": cat,
        "price": float(price),
        "original_price": float(mrp),
        "unit": unit,
        "rating": 4.8 if shelf else 4.6,
        "reviews_count": 320 if shelf else 140,
        "image": _IMG_MAP[img_key],
        "badge": badge,
        "discount": _disc_pct(float(price), float(mrp)),
        "description": f"{title} ({unit}) - Fresh Mandi stock available for fast doorstep delivery across Dropzyy zones.",
        "nutrition": "",
        "supplier_name": "Dropzyy Direct Mandi",
        "is_online": True,
        "in_stock": True,
        "stock_quantity": 50,
        "show_stock_to_customer": True,
        "service_region": "All",
        "service_cities": "",
        "is_deal_item": False,
        "deal_min_order": 200.0,
        "max_qty_per_order": 1,
        "deal_frequency": "daily",
        "grocery_shelf": shelf,
        "shelf_priority": priority,
    }
    for (num, title, cat, unit, mrp, price, img_key, shelf, priority, badge) in _RAW_ITEMS
]

_SEED_FLAG_KEY = "kirana_107_catalog_v1"
_OWNER_FLAG_KEY = "mandi_account_owner_v1"

def _ensure_system_flags(db: Session):
    from sqlalchemy import text
    try:
        db.execute(text("CREATE TABLE IF NOT EXISTS system_flags (flag_key VARCHAR PRIMARY KEY, flag_value VARCHAR)"))
        db.commit()
    except Exception:
        pass

def bind_direct_mandi_owner(db: Session, mongo_db_mod=None, mandi_user_id: int = None) -> int:
    """One-time bind of Dropzyy Direct Mandi products (k1..k12, km_*) to the dedicated dropzyymandi account."""
    if not mandi_user_id:
        return 0
    from sqlalchemy import text
    _ensure_system_flags(db)
    already_bound = False
    try:
        row = db.execute(text("SELECT flag_value FROM system_flags WHERE flag_key = :k"), {"k": _OWNER_FLAG_KEY}).fetchone()
        if row and row[0] == str(mandi_user_id):
            already_bound = True
    except Exception:
        pass
    if mongo_db_mod and getattr(mongo_db_mod, "is_mongo_active", None) and mongo_db_mod.is_mongo_active():
        try:
            m_db = mongo_db_mod.get_mongo_db()
            if m_db is not None and m_db.system_flags.find_one({"flag_key": _OWNER_FLAG_KEY, "flag_value": str(mandi_user_id)}):
                already_bound = True
        except Exception:
            pass
    if already_bound:
        return 0

    updated = 0
    for p in db.query(models.Product).all():
        sname = str(p.supplier_name or "").strip().lower()
        if p.id.startswith("km_") or "dropzyy direct" in sname or "dropzyy mandi" in sname or sname in ("freshkart mandi", "direct mandi", "itc agro", "fresh farm", "ramesh kirana", "amul anand dairy", "amul dairy", "maharashtra farmers", "desi kirana"):
            if p.supplier_user_id is None:
                p.supplier_user_id = int(mandi_user_id)
                updated += 1
    try:
        db.execute(text("INSERT OR REPLACE INTO system_flags (flag_key, flag_value) VALUES (:k, :v)"), {"k": _OWNER_FLAG_KEY, "v": str(mandi_user_id)})
    except Exception:
        pass
    db.commit()

    if mongo_db_mod and getattr(mongo_db_mod, "is_mongo_active", None) and mongo_db_mod.is_mongo_active():
        try:
            m_db = mongo_db_mod.get_mongo_db()
            if m_db is not None:
                direct_regex = {"$regex": "^(dropzyy direct|dropzyy mandi|freshkart mandi|direct mandi|itc agro|fresh farm|ramesh kirana|amul|maharashtra farmers|desi kirana)", "$options": "i"}
                m_db.products.update_many(
                    {"$or": [{"id": {"$regex": "^km_"}}, {"supplier_name": direct_regex}], "supplier_user_id": {"$in": [None, ""]}},
                    {"$set": {"supplier_user_id": str(mandi_user_id), "supplier_company_name": "Dropzyy Direct Mandi"}}
                )
                m_db.system_flags.update_one(
                    {"flag_key": _OWNER_FLAG_KEY},
                    {"$set": {"flag_key": _OWNER_FLAG_KEY, "flag_value": str(mandi_user_id), "updated_at": datetime.datetime.utcnow()}},
                    upsert=True
                )
        except Exception:
            pass
    return updated

def seed_kirana_107_catalog(db: Session, mongo_db_mod=None, mandi_user_id: int = None) -> int:
    """
    One-time idempotent import of the 107 notebook Kirana items into SQLite and MongoDB.
    Uses `system_flags` so items deleted later by Admin stay deleted across restarts.
    """
    from sqlalchemy import text
    _ensure_system_flags(db)
    already_seeded = False
    try:
        row = db.execute(
            text("SELECT flag_value FROM system_flags WHERE flag_key = :k"),
            {"k": _SEED_FLAG_KEY}
        ).fetchone()
        if row and row[0] == "done":
            already_seeded = True
    except Exception:
        pass

    if mongo_db_mod and getattr(mongo_db_mod, "is_mongo_active", None) and mongo_db_mod.is_mongo_active():
        try:
            m_db = mongo_db_mod.get_mongo_db()
            if m_db is not None and m_db.system_flags.find_one({"flag_key": _SEED_FLAG_KEY, "flag_value": "done"}):
                already_seeded = True
        except Exception:
            pass

    if already_seeded:
        bind_direct_mandi_owner(db, mongo_db_mod, mandi_user_id)
        return 0

    inserted = 0
    existing_ids = {r[0] for r in db.query(models.Product.id).all()}
    for item in KIRANA_NOTEBOOK_PRODUCTS_107:
        if item["id"] not in existing_ids:
            db.add(models.Product(
                id=item["id"],
                title=item["title"],
                category=item["category"],
                price=item["price"],
                original_price=item["original_price"],
                unit=item["unit"],
                rating=item["rating"],
                reviews_count=item["reviews_count"],
                image=item["image"],
                badge=item["badge"],
                discount=item["discount"],
                description=item["description"],
                nutrition=item["nutrition"],
                supplier_name=item["supplier_name"],
                supplier_user_id=int(mandi_user_id) if mandi_user_id else None,
                is_online=True,
                in_stock=True,
                stock_quantity=50,
                show_stock_to_customer=True,
                service_region="All",
                service_cities="",
                is_deal_item=False,
                deal_min_order=200.0,
                max_qty_per_order=1,
                deal_frequency="daily",
                grocery_shelf=item["grocery_shelf"],
                shelf_priority=item["shelf_priority"],
            ))
            inserted += 1

    try:
        db.execute(
            text("INSERT OR REPLACE INTO system_flags (flag_key, flag_value) VALUES (:k, 'done')"),
            {"k": _SEED_FLAG_KEY}
        )
    except Exception:
        pass
    db.commit()

    if mongo_db_mod and getattr(mongo_db_mod, "is_mongo_active", None) and mongo_db_mod.is_mongo_active():
        try:
            m_db = mongo_db_mod.get_mongo_db()
            if m_db is not None:
                for item in KIRANA_NOTEBOOK_PRODUCTS_107:
                    if not m_db.products.find_one({"id": item["id"]}):
                        doc = {
                            **item,
                            "supplier_company_name": "Dropzyy Direct Mandi",
                            "supplier_user_id": str(mandi_user_id) if mandi_user_id else None,
                            "variants": None,
                            "food_type": None,
                        }
                        m_db.products.update_one({"id": item["id"]}, {"$set": doc}, upsert=True)
                m_db.system_flags.update_one(
                    {"flag_key": _SEED_FLAG_KEY},
                    {"$set": {"flag_key": _SEED_FLAG_KEY, "flag_value": "done", "updated_at": datetime.datetime.utcnow()}},
                    upsert=True
                )
        except Exception as m_err:
            print(f"[KIRANA 107 MONGO SEED NOTICE]: {m_err}")

    bind_direct_mandi_owner(db, mongo_db_mod, mandi_user_id)
    if inserted:
        print(f"[KIRANA 107 SEED] Imported {inserted} Kirana catalog items.")
    return inserted
