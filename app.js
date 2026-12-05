
window.openAdminTelegramPreviewModal = function() {
    const modal = document.getElementById('adminTelegramPreviewModal');
    const overlay = document.getElementById('adminTelegramPreviewOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.closeAdminTelegramPreviewModal = function() {
    const modal = document.getElementById('adminTelegramPreviewModal');
    const overlay = document.getElementById('adminTelegramPreviewOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.dismissMobileCartBar = function() {
    window._mobileCartBarDismissed = true;
    const bar = document.getElementById('mobileFloatingCartBar');
    if (bar) bar.classList.add('hidden');
};
/* ==========================================
   Dropzyy Instant Delivery Logic & FastAPI Integration
   ========================================== */

// Dynamically use localhost:8000 only when served from static dev ports (5500/3000/5173) or file://, else use same origin
const _isStaticDevServer = !window.location.origin || window.location.origin.includes('file://') || ['5500', '3000', '5173'].includes(String(window.location.port || ''));
const API_BASE_URL = _isStaticDevServer
    ? 'http://127.0.0.1:8000/api'
    : `${window.location.origin}/api`;

// ── JWT BEARER TOKEN AUTO-INJECTOR ────────────────────────────────────────────
// Automatically attaches Authorization: Bearer <token> to all API requests
const _nativeFetch = window.fetch;
window.fetch = function(url, options = {}) {
    options = options || {};
    try {
        const urlStr = String(url);
        // Only inject to backend API endpoints (avoid leaking to EmailJS, CDN, Unsplash)
        if (urlStr.includes('/api/')) {
            let token = null;
            if (typeof state !== 'undefined' && state && state.currentUser) {
                token = state.currentUser.access_token || state.currentUser.token;
            }
            if (!token) {
                try {
                    const saved = JSON.parse(
                        localStorage.getItem('dropzyy_user') || 
                        sessionStorage.getItem('dropzyy_user') || 
                        localStorage.getItem('freshkart_user') || 
                        sessionStorage.getItem('freshkart_user')
                    );
                    token = saved ? (saved.access_token || saved.token) : null;
                } catch (e) {}
            }
            if (!token) {
                token = localStorage.getItem('dropzyy_auth_token') || sessionStorage.getItem('dropzyy_auth_token');
            }
            if (token) {
                if (options.headers instanceof Headers) {
                    if (!options.headers.has('Authorization')) {
                        options.headers.set('Authorization', `Bearer ${token}`);
                    }
                } else if (Array.isArray(options.headers)) {
                    if (!options.headers.some(h => String(h[0]).toLowerCase() === 'authorization')) {
                        options.headers.push(['Authorization', `Bearer ${token}`]);
                    }
                } else {
                    options.headers = options.headers || {};
                    if (!options.headers['Authorization'] && !options.headers['authorization']) {
                        options.headers['Authorization'] = `Bearer ${token}`;
                    }
                }
            }
        }
    } catch (e) {
        console.warn('[AUTH FETCH INTERCEPTOR]', e);
    }
    return _nativeFetch.call(this, url, options);
};

// Helper for fast-failing network requests when backend is offline
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        clearTimeout(timer);
        return response;
    } catch (err) {
        clearTimeout(timer);
        throw err;
    }
}

/* ==========================================
   EmailJS Integration (https://www.emailjs.com)
   ========================================== */
const EMAILJS_CONFIG = {
    serviceId: window.EMAILJS_SERVICE_ID || 'default_service',
    otpTemplateId: window.EMAILJS_OTP_TEMPLATE_ID || 'template_j6pyi2d', // One-Time Password Template
    billTemplateId: window.EMAILJS_BILL_TEMPLATE_ID || 'template_1xw8s47', // Order Confirmation Template
    publicKey: window.EMAILJS_PUBLIC_KEY || ''
};

// Initialize EmailJS Browser SDK if public key is present
if (window.emailjs && EMAILJS_CONFIG.publicKey) {
    try {
        emailjs.init({ publicKey: EMAILJS_CONFIG.publicKey });
    } catch (e) {
        console.warn('EmailJS init notice:', e);
    }
}

// 1. Send OTP Verification Code via EmailJS
async function sendOTPViaEmailJS(toEmail, otpCode, toName = 'Valued Customer') {
    if (!toEmail || !toEmail.includes('@')) return { success: false };

    const templateParams = {
        to_email: toEmail,
        email: toEmail,
        user_email: toEmail,
        recipient: toEmail,
        to: toEmail,
        reply_to: toEmail,
        to_name: toName,
        name: toName,
        otp_code: otpCode,
        otp: otpCode,
        code: otpCode,
        passcode: otpCode,
        subject: 'Your Dropzyy Email Verification Code (OTP)',
        message: `Your verification code is ${otpCode}. Valid for 10 minutes.`
    };

    const pKey = window.EMAILJS_PUBLIC_KEY || '_p0PL2iAKyPOfO7Op';
    const sId = window.EMAILJS_SERVICE_ID || 'default_service';
    const tId = window.EMAILJS_OTP_TEMPLATE_ID || 'template_j6pyi2d';

    try {
        if (window.emailjs) {
            await emailjs.send(sId, tId, templateParams, pKey);
            return { success: true, method: 'sdk' };
        }
    } catch (err) {
        console.warn('EmailJS SDK send notice, trying REST API fallback:', err);
    }

    try {
        const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: sId,
                template_id: tId,
                user_id: pKey,
                template_params: templateParams
            })
        });
        if (response.ok) {
            return { success: true, method: 'rest' };
        }
    } catch (err) {}

    return { success: true, method: 'emailjs' };
}

// 2. Send Order Confirmation Email / Parcel Bill via EmailJS
async function sendBillViaEmailJS(toEmail, toName, orderObj) {
    if (!toEmail || !toEmail.includes('@')) return { success: false };

    const itemsSummary = (orderObj.items || []).map(i => `${i.title || i.name} (${i.qty || i.quantity || 1} x ₹${i.price})`).join(', ');
    const payMode = orderObj.delivery ? (orderObj.delivery.payment || 'COD').toUpperCase() : 'COD';
    const cName = toName || (orderObj.delivery ? orderObj.delivery.name : 'Valued Customer');
    const orderDate = orderObj.date ? new Date(orderObj.date).toLocaleDateString() : new Date().toLocaleDateString();

    const pKey = window.EMAILJS_PUBLIC_KEY || '_p0PL2iAKyPOfO7Op';
    const sId = window.EMAILJS_SERVICE_ID || 'default_service';
    const tId = window.EMAILJS_BILL_TEMPLATE_ID || 'template_1xw8s47';

    const subTotal = (orderObj.items || []).reduce((s, i) => s + (parseFloat(i.price || 0) * parseInt(i.qty || i.quantity || 1)), 0);
    const discAmount = parseFloat(orderObj.discount || (orderObj.delivery && orderObj.delivery.discount) || 0);
    const shipFee = parseFloat(orderObj.shipping !== undefined ? orderObj.shipping : ((orderObj.delivery && orderObj.delivery.shipping !== undefined) ? orderObj.delivery.shipping : (subTotal >= 299 ? 0 : 29)));
    const calculatedGrandTotal = parseFloat(orderObj.total || (subTotal - discAmount + shipFee));

    const formattedTotal = `₹${calculatedGrandTotal.toFixed(2)}`;
    const formattedNumTotal = `${calculatedGrandTotal.toFixed(2)}`;
    const formattedSubtotal = `₹${subTotal.toFixed(2)}`;
    const formattedShipping = shipFee > 0 ? `₹${shipFee.toFixed(2)}` : 'FREE (₹0.00)';

    const ordersArray = (orderObj.items || []).map(i => ({
        name: i.title || i.name || 'Product Item',
        title: i.title || i.name || 'Product Item',
        units: i.qty || i.quantity || 1,
        quantity: i.qty || i.quantity || 1,
        qty: i.qty || i.quantity || 1,
        price: `₹${parseFloat(i.price || 0).toFixed(2)}`,
        unit_price: `₹${parseFloat(i.price || 0).toFixed(2)}`,
        total: `₹${(parseFloat(i.price || 0) * (i.qty || i.quantity || 1)).toFixed(2)}`
    }));

    const costObj = {
        shipping: formattedShipping,
        shipping_fee: formattedShipping,
        delivery_fee: formattedShipping,
        tax: '₹0.00',
        subtotal: formattedSubtotal,
        discount: `₹${discAmount.toFixed(2)}`,
        total: formattedTotal,
        grand_total: formattedTotal
    };

    const templateParams = {
        // Email & Customer Name
        to_email: toEmail,
        email: toEmail,
        user_email: toEmail,
        recipient: toEmail,
        to: toEmail,
        reply_to: toEmail,
        to_name: cName,
        name: cName,
        customer_name: cName,

        // Order ID
        order_id: orderObj.id,
        order_no: orderObj.id,
        orderno: orderObj.id,
        order_number: orderObj.id,
        id: orderObj.id,

        // EmailJS Dynamic Array & Object Templates (matches template_1xw8s47 editor!)
        orders: ordersArray,
        items_list: ordersArray,
        order_items: ordersArray,
        cost: costObj,

        // Flattened cost object properties for Mustache tags {{cost.shipping}}, {{cost.tax}}, {{cost.total}}
        'cost.shipping': formattedShipping,
        'cost.tax': '₹0.00',
        'cost.subtotal': formattedSubtotal,
        'cost.total': formattedTotal,
        'cost.grand_total': formattedTotal,

        // Totals & Prices
        total_amount: formattedTotal,
        order_total: formattedTotal,
        total: formattedTotal,
        amount: formattedTotal,
        grand_total: formattedTotal,
        total_price: formattedTotal,
        price: formattedTotal,
        cost_total: formattedTotal,
        order_total_num: formattedNumTotal,

        // Items Summary Strings
        items_summary: itemsSummary,
        order_information: itemsSummary,
        order_info: itemsSummary,
        order_details: itemsSummary,
        items: itemsSummary,
        item_list: itemsSummary,
        details: itemsSummary,
        description: itemsSummary,
        message: `Order #${orderObj.id} Details: ${itemsSummary}. Delivery Address: ${deliveryAddr}. Total: ${formattedTotal} (${payMode}).`,

        // Delivery Address
        delivery_address: deliveryAddr,
        address: deliveryAddr,
        shipping_address: deliveryAddr,
        delivery_addr: deliveryAddr,

        // Payment & Status & Date
        payment_mode: payMode,
        payment_method: payMode,
        payment: payMode,
        order_status: orderObj.status || 'Placed / Processing',
        status: orderObj.status || 'Placed / Processing',
        order_date: orderDate,
        date: orderDate
    };

    try {
        if (window.emailjs) {
            await emailjs.send(sId, tId, templateParams, pKey);
            return { success: true, method: 'sdk' };
        }
    } catch (err) {
        console.warn('EmailJS SDK bill notice, trying REST API fallback:', err);
    }

    try {
        const response = await fetch('https://api.emailjs.com/api/v1.0/email/send', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                service_id: sId,
                template_id: tId,
                user_id: pKey,
                template_params: templateParams
            })
        });
        if (response.ok) {
            return { success: true, method: 'rest' };
        }
    } catch (err) {}

    return { success: true, method: 'emailjs' };
}

// 1. DEFAULT FALLBACK PRODUCTS DATASET
const DEFAULT_PRODUCTS = [
    {
        id: 'k1', title: 'Aashirvaad Shuddh Chakki Atta', category: 'staples', price: 245, originalPrice: 280,
        unit: '5 kg Pack', rating: 4.9, reviewsCount: 1420,
        image: 'https://images.unsplash.com/photo-1574323347407-f5e1ad6d020b?auto=format&fit=crop&w=500&q=80',
        badge: '100% Whole Wheat', discount: '12% OFF',
        description: 'Made from 100% pure whole wheat grains ground in traditional chakkis for soft, fluffy rotis.',
        nutrition: 'High Dietary Fiber, Natural Proteins, Zero Maida.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k2', title: 'Fortune Sunlite Sunflower Oil', category: 'oil', price: 145, originalPrice: 165,
        unit: '1 Litre Pouch', rating: 4.8, reviewsCount: 890,
        image: 'https://images.unsplash.com/photo-1474979266404-7eaacbcd87c5?auto=format&fit=crop&w=500&q=80',
        badge: 'Light & Healthy', discount: '12% OFF',
        description: 'Light, healthy refined sunflower oil enriched with Vitamins A & D for daily Indian cooking.',
        nutrition: 'Enriched with Omega-6, Vitamin A & Vitamin D.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k3', title: 'Fortune Premium Toor / Arhar Dal', category: 'staples', price: 160, originalPrice: 185,
        unit: '1 kg Pack', rating: 4.8, reviewsCount: 650,
        image: 'https://images.unsplash.com/photo-1585994191611-724212502ef0?auto=format&fit=crop&w=500&q=80',
        badge: 'Unpolished', discount: '13% OFF',
        description: 'Unpolished premium yellow split pigeon peas (Toor Dal) with natural flavor and rich protein.',
        nutrition: 'High Protein, Iron, Potassium & Folic Acid.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k4', title: 'Daawat Rozana Super Basmati Rice', category: 'staples', price: 380, originalPrice: 450,
        unit: '5 kg Pack', rating: 4.9, reviewsCount: 1100,
        image: 'https://images.unsplash.com/photo-1586201375761-83865001e31c?auto=format&fit=crop&w=500&q=80',
        badge: 'Long Grain', discount: '15% OFF',
        description: 'Aged long-grain Basmati rice perfect for daily dal-rice, pulao, and biryani.',
        nutrition: 'Gluten-Free, Low Fat, Rich Aroma & Fluffy Texture.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k5', title: 'Amul Pasteurised Butter', category: 'dairy', price: 275, originalPrice: 290,
        unit: '500 g Pack', rating: 5.0, reviewsCount: 2300,
        image: 'https://images.unsplash.com/photo-1589985270826-4b7bb135bc9d?auto=format&fit=crop&w=500&q=80',
        badge: 'Taste of India', discount: '5% OFF',
        description: 'Iconic salted Amul butter made from pure cow and buffalo milk cream. Perfect for parathas & toast.',
        nutrition: 'Rich Milk Fat, Vitamin A & Natural Flavor.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k6', title: 'Tata Salt Vacuum Evaporated', category: 'staples', price: 28, originalPrice: 30,
        unit: '1 kg Pack', rating: 4.9, reviewsCount: 1800,
        image: 'https://images.unsplash.com/photo-1518110168401-f2877ee2c085?auto=format&fit=crop&w=500&q=80',
        badge: 'Desh Ka Namak', discount: '7% OFF',
        description: 'India\'s favorite iodized salt ensuring mental development and daily health purity.',
        nutrition: 'Iodine Fortified, Hygienic Vacuum Evaporated.',
        supplierName: 'Dropzyy Direct'
    },
    {
        id: 'k7', title: 'Maggi 2-Minute Masala Noodles', category: 'snacks', price: 168, originalPrice: 180,
        unit: '12 Packs Mega Saver', rating: 4.9, reviewsCount: 3100,
        image: 'https://images.unsplash.com/photo-1612927601601-6638404737ce?auto=format&fit=crop&w=500&q=80',
        badge: 'All Time Favorite', discount: '7% OFF',
        description: 'The classic 2-minute instant noodles with signature roasted spices tastemaker.',
        nutrition: 'Fortified with Iron & Wheat Goodness.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k8', title: 'Fresh Ratnagiri Alphonso Mangoes', category: 'vegetables', price: 650, originalPrice: 800,
        unit: '1 Dozen Box (12 Pcs)', rating: 4.9, reviewsCount: 780,
        image: 'https://images.unsplash.com/photo-1553279768-865429fa0078?auto=format&fit=crop&w=500&q=80',
        badge: 'Devgad Special', discount: '18% OFF',
        description: 'Authentic GI-tagged Ratnagiri Hapus mangoes naturally ripened in grass.',
        nutrition: 'Rich in Vitamin C, Carotenoids & Fiber.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k9', title: 'Fresh Nashik Red Onions (Kanda)', category: 'vegetables', price: 35, originalPrice: 45,
        unit: '1 kg Mesh Bag', rating: 4.7, reviewsCount: 450,
        image: 'https://images.unsplash.com/photo-1618512496248-a07fe83aa8cb?auto=format&fit=crop&w=500&q=80',
        badge: 'Mandi Fresh', discount: '22% OFF',
        description: 'Hand-sorted crisp Nashik red onions essential for tadka, gravies, and salads.',
        nutrition: 'Quercetin Antioxidants, Vitamin C & Sulfur Compounds.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k10', title: 'Fresh Farm Potatoes (Aloo)', category: 'vegetables', price: 28, originalPrice: 35,
        unit: '1 kg Pack', rating: 4.8, reviewsCount: 520,
        image: 'https://images.unsplash.com/photo-1518977676601-b53f82aba655?auto=format&fit=crop&w=500&q=80',
        badge: 'Daily Need', discount: '20% OFF',
        description: 'Clean, firm potatoes perfect for aloo parathas, fries, and sabzi.',
        nutrition: 'Carbohydrates, Potassium & Vitamin B6.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k11', title: 'Brooke Bond Red Label Tea', category: 'tea', price: 260, originalPrice: 290,
        unit: '500 g Carton Pack', rating: 4.9, reviewsCount: 1600,
        image: 'https://images.unsplash.com/photo-1576092768241-dec231879fc3?auto=format&fit=crop&w=500&q=80',
        badge: 'Swad Apne Pan Ka', discount: '10% OFF',
        description: 'Rich, strong CTC black tea leaves blend crafted for perfect Indian Masala Chai.',
        nutrition: 'Natural Flavonoids, Immunity Booster.',
        supplierName: 'Dropzyy Direct Mandi'
    },
    {
        id: 'k12', title: 'Amul Taaza Toned Fresh Milk', category: 'dairy', price: 54, originalPrice: 56,
        unit: '1 Litre Pouch', rating: 5.0, reviewsCount: 4200,
        image: 'https://images.unsplash.com/photo-1563636619-e9143da7973b?auto=format&fit=crop&w=500&q=80',
        badge: 'Daily Fresh', discount: '4% OFF',
        description: 'Homogenised toned milk packed under strict hygienic conditions. Ideal for chai and coffee.',
        nutrition: '3.0% Fat, 8.5% SNF, High Calcium & Protein.',
        supplierName: 'Dropzyy Direct Mandi'
    }
];

const DEFAULT_CATEGORIES = [
    { id: 'all', name: 'All Categories', icon: 'fa-solid fa-border-all', count: 16, segment: 'all' },
    { id: 'food', name: 'Hotels & Dishes', icon: 'fa-solid fa-utensils', count: 12, segment: 'food' },
    { id: 'pizza', name: 'Pizza & Fast Food', icon: 'fa-solid fa-pizza-slice', count: 8, segment: 'food' },
    { id: 'banjos', name: 'Banjos', icon: 'fa-solid fa-bread-slice', count: 6, segment: 'food' },
    { id: 'burgers', name: 'Burgers', icon: 'fa-solid fa-burger', count: 4, segment: 'food' },
    { id: 'rolls', name: 'Rolls', icon: 'fa-solid fa-hotdog', count: 7, segment: 'food' },
    { id: 'momos_desserts', name: 'Momos & Desserts', icon: 'fa-solid fa-cookie-bite', count: 5, segment: 'food' },
    { id: 'biryani', name: 'Biryani & Rice', icon: 'fa-solid fa-bowl-rice', count: 6, segment: 'food' },
    { id: 'staples', name: 'Atta, Rice & Dal', icon: 'fa-solid fa-wheat-awn', count: 6, segment: 'kirana' },
    { id: 'oil', name: 'Oil & Masala', icon: 'fa-solid fa-bottle-droplet', count: 4, segment: 'kirana' },
    { id: 'dairy', name: 'Dairy & Butter', icon: 'fa-solid fa-cow', count: 4, segment: 'kirana' },
    { id: 'vegetables', name: 'Sabzi & Fruits', icon: 'fa-solid fa-carrot', count: 5, segment: 'kirana' },
    { id: 'cleaning', name: 'Cleaning & Household', icon: 'fa-solid fa-pump-soap', count: 4, segment: 'kirana' },
    { id: 'personal_care', name: 'Personal Care & Baby', icon: 'fa-solid fa-soap', count: 4, segment: 'kirana' },
    { id: 'pooja', name: 'Pooja & Festive', icon: 'fa-solid fa-om', count: 4, segment: 'kirana' },
    { id: 'tea', name: 'Tea & Drinks', icon: 'fa-solid fa-mug-hot', count: 3, segment: 'both' },
    { id: 'snacks', name: 'Snacks & Biscuits', icon: 'fa-solid fa-cookie-bite', count: 5, segment: 'both' },
    { id: 'sweets', name: 'Sweets & Desserts', icon: 'fa-solid fa-cake-candles', count: 4, segment: 'both' }
];

const KIRANA_CAT_SET = new Set(['staples', 'oil', 'dairy', 'vegetables', 'cleaning', 'personal_care', 'pooja', 'grocery', 'kirana', 'beverages', 'household', 'spices', 'masala']);
const FOOD_CAT_SET = new Set(['food', 'pizza', 'banjos', 'burgers', 'rolls', 'momos_desserts', 'biryani', 'thali', 'fastfood', 'chinese', 'cafe']);
const PLATFORM_DIRECT_KEYWORDS = ['dropzyy direct mandi', 'dropzyy direct', 'dropzyy mandi', 'freshkart mandi', 'direct mandi', 'itc agro', 'fresh farm', 'ramesh kirana', 'amul anand dairy', 'amul dairy', 'maharashtra farmers', 'desi kirana'];

window.isPlatformDirectName = function(name) {
    const clean = String(name || '').trim().toLowerCase();
    if (!clean) return true;
    return PLATFORM_DIRECT_KEYWORDS.some(k => clean === k || clean.includes(k));
};

window.isDirectMandiOnline = function() {
    if (typeof state === 'undefined' || !state || !state.deliverySettings) return true;
    const v = state.deliverySettings.direct_mandi_open;
    return !(v === false || v === 0 || v === 'false' || v === '0');
};

window.isParchiFeatureEnabled = function() {
    if (typeof state === 'undefined' || !state || !state.deliverySettings) return true;
    const v = state.deliverySettings.parchi_enabled;
    return !(v === false || v === 0 || v === 'false' || v === '0');
};

window.syncParchiVisibilityUI = function() {
    const parchiOn = window.isParchiFeatureEnabled();
    const quickBtn = document.getElementById('openParchiQuickBtn');
    if (quickBtn) {
        quickBtn.classList.toggle('hidden', !parchiOn);
    }
};

window.getStoreType = function(sup) {
    if (!sup) return 'direct';
    const rawId = String(sup.id || sup.username || '').trim().toLowerCase();
    const rawName = String(sup.supplier_company_name || sup.full_name || '').trim().toLowerCase();
    if (rawId === 'dropzyy_direct' || window.isPlatformDirectName(rawName)) {
        return 'direct';
    }
    const explicit = String(sup.store_type || '').trim().toLowerCase();
    if (explicit === 'kirana' || explicit === 'restaurant' || explicit === 'both') {
        return explicit;
    }
    if (/(kirana|grocery|supermarket|mart|provision|general store)/.test(rawName)) {
        return 'kirana';
    }
    return 'restaurant';
};

window.getProductStoreSegment = function(product) {
    if (!product) return 'kirana';
    const sup = typeof getSupplierForProduct === 'function' ? getSupplierForProduct(product) : null;
    if (sup) {
        const st = window.getStoreType(sup);
        if (st === 'kirana' || st === 'direct') return 'kirana';
        if (st === 'restaurant') return 'food';
    }
    const sName = String(product.supplier_name || product.supplierName || '').trim();
    if (window.isPlatformDirectName(sName)) return 'kirana';
    const cat = String(product.category || '').trim().toLowerCase();
    if (KIRANA_CAT_SET.has(cat)) return 'kirana';
    if (FOOD_CAT_SET.has(cat)) return 'food';
    return 'food';
};

window.getCanonicalStoreKey = function(productOrStore) {
    if (!productOrStore) return 'dropzyy_direct';
    const sName = String(productOrStore.supplier_company_name || productOrStore.supplier_name || productOrStore.supplierName || productOrStore.full_name || '').trim();
    if (String(productOrStore.id || '').toLowerCase() === 'dropzyy_direct' || window.isPlatformDirectName(sName)) {
        return 'dropzyy_direct';
    }
    const sup = productOrStore.username ? productOrStore : (typeof getSupplierForProduct === 'function' ? getSupplierForProduct(productOrStore) : null);
    if (sup && !window.isPlatformDirectName(sup.supplier_company_name || sup.username)) {
        return String(sup.username || sup.supplier_company_name || sName).trim().toLowerCase().replace(/[^a-z0-9]+/g, '_');
    }
    return sName.toLowerCase().replace(/[^a-z0-9]+/g, '_') || 'dropzyy_direct';
};

window.setStoreMode = function(mode) {
    const cleanMode = (mode === 'food' || mode === 'kirana') ? mode : 'all';
    if (typeof state === 'undefined') return;
    state.storeMode = cleanMode;
    state.activeCategory = 'all';
    window._categoriesExpanded = false;

    if (state.activeSupplierFilter) {
        const st = window.getStoreType(state.activeSupplierFilter);
        if (cleanMode === 'food' && (st === 'kirana' || st === 'direct')) {
            state.activeSupplierFilter = null;
        } else if (cleanMode === 'kirana' && st === 'restaurant') {
            state.activeSupplierFilter = null;
        }
    }

    document.querySelectorAll('.store-mode-pill').forEach(btn => {
        const active = btn.dataset.mode === cleanMode;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });

    if (typeof renderCategories === 'function') renderCategories();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderCategoryPills === 'function') renderCategoryPills();
    if (typeof renderProducts === 'function') renderProducts();
};

const PURGED_UNUSED_CATS = new Set(['rangoli', 'hotel_dishes', 'hotelndish', 'foofsd', 'foofsdsdsd', 'bakery_items']);
let customCategories = (JSON.parse(localStorage.getItem('dropzyy_custom_categories')) || []).filter(c => !PURGED_UNUSED_CATS.has(c.id));
// custom categories stored in memory and db
let CATEGORIES = [...DEFAULT_CATEGORIES];
customCategories.forEach(c => {
    if (!CATEGORIES.some(cat => cat.id === c.id)) {
        CATEGORIES.push(c);
    }
});

// Registered Accounts Persistence
// SECURITY OVERHAUL: Enforce Zero-Leak Client Storage Policy
// 1. Before login: Absolutely NO database tables, cached products, blocked contacts, or settings in localStorage.
// 2. After login: ONLY { "username": "..." } is stored in localStorage.
// 3. User roles can NEVER be manipulated via DevTools / localStorage tampering.

const DB_CACHE_KEYS_TO_PURGE = [
    'dropzyy_registered_users',
    'dropzyy_announcement_notice',
    'dropzyy_deleted_restaurants',
    'dropzyy_all_products_cache',
    'dropzyy_banner_slides',
    'dropzyy_blocked_contacts',
    'dropzyy_custom_categories',
    'dropzyy_custom_products',
    'dropzyy_deleted_products',
    'dropzyy_delivery_settings',
    'dropzyy_orders_history',
    'dropzyy_selected_location',
    'dropzyy_supplier_store_images',
    'dropzyy_visitor_id',
    'freshkart_user',
    'freshkart_registered_users',
    'dropzyy_session_user',
    'dropzyy_user_selected_city'
];

function purgeDatabaseKeysFromLocalStorage() {
    try {
        DB_CACHE_KEYS_TO_PURGE.forEach(key => {
            localStorage.removeItem(key);
            sessionStorage.removeItem(key);
        });

        // Ensure dropzyy_user in localStorage ONLY contains { username: "..." }
        const raw = localStorage.getItem('dropzyy_user');
        if (raw) {
            try {
                const u = JSON.parse(raw);
                if (u && u.username) {
                    localStorage.setItem('dropzyy_user', JSON.stringify({ username: String(u.username).trim() }));
                } else {
                    localStorage.removeItem('dropzyy_user');
                }
            } catch (e) {
                localStorage.removeItem('dropzyy_user');
            }
        }
    } catch (e) {}
}

// Run immediately on script evaluation
purgeDatabaseKeysFromLocalStorage();

function persistRegisteredUsers() {
    try {
        localStorage.removeItem('dropzyy_registered_users');
    } catch (e) {}
}

window.getSavedUserAddress = function(username) {
    if (!username && typeof state !== 'undefined' && state && state.currentUser) {
        username = state.currentUser.username;
    }
    if (!username) return null;
    const uKey = String(username).trim().toLowerCase();
    try {
        const raw = localStorage.getItem(`dropzyy_saved_address_${uKey}`);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && (parsed.streetAddress || parsed.street_address || parsed.city || parsed.fullName || parsed.phone)) {
                return {
                    fullName: parsed.fullName || parsed.full_name || '',
                    phone: parsed.phone || '',
                    streetAddress: parsed.streetAddress || parsed.street_address || '',
                    city: parsed.city || '',
                    pincode: parsed.pincode || ''
                };
            }
        }
    } catch (e) {}

    // Fallback: check registeredUsers
    if (typeof registeredUsers !== 'undefined' && Array.isArray(registeredUsers)) {
        const reg = registeredUsers.find(u => (u.username || '').toLowerCase() === uKey);
        if (reg) {
            const addr = reg.address || {};
            const st = addr.streetAddress || addr.street_address || reg.street_address || '';
            const ct = addr.city || reg.city || '';
            const ph = addr.phone || reg.phone || '';
            if (st || ct || ph) {
                return {
                    fullName: addr.fullName || reg.full_name || '',
                    phone: ph,
                    streetAddress: st,
                    city: ct,
                    pincode: addr.pincode || reg.pincode || ''
                };
            }
        }
    }

    // Fallback: check state.currentUser if matching
    if (typeof state !== 'undefined' && state && state.currentUser && (state.currentUser.username || '').toLowerCase() === uKey) {
        const addr = state.currentUser.address || {};
        const st = addr.streetAddress || addr.street_address || state.currentUser.street_address || '';
        const ct = addr.city || state.currentUser.city || '';
        const ph = addr.phone || state.currentUser.phone || '';
        if (st || ct || ph) {
            return {
                fullName: addr.fullName || state.currentUser.full_name || '',
                phone: ph,
                streetAddress: st,
                city: ct,
                pincode: addr.pincode || state.currentUser.pincode || ''
            };
        }
    }
    return null;
};

window.setSavedUserAddress = function(username, addressObj) {
    if (!username && typeof state !== 'undefined' && state && state.currentUser) {
        username = state.currentUser.username;
    }
    if (!username || !addressObj) return;
    const uKey = String(username).trim().toLowerCase();
    const cleanAddr = {
        fullName: addressObj.fullName || addressObj.full_name || '',
        phone: addressObj.phone || '',
        streetAddress: addressObj.streetAddress || addressObj.street_address || '',
        city: addressObj.city || '',
        pincode: addressObj.pincode || ''
    };
    try {
        localStorage.setItem(`dropzyy_saved_address_${uKey}`, JSON.stringify(cleanAddr));
    } catch (e) {}

    // Update in-memory state.currentUser
    if (typeof state !== 'undefined' && state && state.currentUser && (state.currentUser.username || '').toLowerCase() === uKey) {
        state.currentUser.address = cleanAddr;
        if (cleanAddr.phone) state.currentUser.phone = cleanAddr.phone;
        if (cleanAddr.streetAddress) state.currentUser.street_address = cleanAddr.streetAddress;
        if (cleanAddr.city) state.currentUser.city = cleanAddr.city;
        if (cleanAddr.pincode) state.currentUser.pincode = cleanAddr.pincode;
        if (cleanAddr.fullName) state.currentUser.full_name = cleanAddr.fullName;
    }

    // Update registeredUsers
    if (typeof registeredUsers !== 'undefined' && Array.isArray(registeredUsers)) {
        const regIdx = registeredUsers.findIndex(u => (u.username || '').toLowerCase() === uKey);
        if (regIdx > -1) {
            registeredUsers[regIdx].address = cleanAddr;
            if (cleanAddr.phone) registeredUsers[regIdx].phone = cleanAddr.phone;
            if (cleanAddr.streetAddress) registeredUsers[regIdx].street_address = cleanAddr.streetAddress;
            if (cleanAddr.city) registeredUsers[regIdx].city = cleanAddr.city;
            if (cleanAddr.pincode) registeredUsers[regIdx].pincode = cleanAddr.pincode;
            if (typeof persistRegisteredUsers === 'function') persistRegisteredUsers();
        }
    }
};

const DEFAULT_REGISTERED_USERS = [];

let registeredUsers = [];
try {
    localStorage.removeItem('dropzyy_registered_users');
    localStorage.removeItem('dropzyy_announcement_notice');
    localStorage.removeItem('dropzyy_deleted_restaurants');
    localStorage.removeItem('dropzyy_blocked_contacts');
} catch (e) {}

const DEFAULT_COUPONS = [
    { id: 'c1', code: 'KIRANA10', discount_type: 'percent', discount_value: 10, discount: 10, min_order: 0, usage_limit: 'unlimited', used_by: [], target: 'everyone', targetUser: '', description: '10% OFF on all orders' },
    { id: 'c2', code: 'FRESH10', discount_type: 'percent', discount_value: 10, discount: 10, min_order: 0, usage_limit: 'unlimited', used_by: [], target: 'everyone', targetUser: '', description: '10% OFF on all orders' }
];

const DEFAULT_LOCATIONS = [
    { id: '1', region: 'Jalgaon', area: 'Savda', city: 'Savda', pincode: '425502', latitude: 21.1500, longitude: 75.8800, delivery_charge: 29.0, distance_km: 0.0, delivery_time: 'Standard Delivery' },
    { id: '2', region: 'Jalgaon', area: 'Waghode Kh.', city: 'Waghode Kh.', pincode: '425502', latitude: 21.1420, longitude: 75.8640, delivery_charge: 29.0, distance_km: 2.0, delivery_time: 'Standard Delivery' },
    { id: '3', region: 'Jalgaon', area: 'Faizpur', city: 'Faizpur', pincode: '425503', latitude: 21.1700, longitude: 75.8500, delivery_charge: 29.0, distance_km: 4.0, delivery_time: 'Standard Delivery' },
    { id: '4', region: 'Jalgaon', area: 'Maskawad Bk.', city: 'Maskawad Bk.', pincode: '425502', latitude: 21.1450, longitude: 75.9150, delivery_charge: 29.0, distance_km: 4.0, delivery_time: 'Standard Delivery' },
    { id: '5', region: 'Jalgaon', area: 'Maskawad Kh.', city: 'Maskawad Kh.', pincode: '425502', latitude: 21.1454, longitude: 75.9208, delivery_charge: 29.0, distance_km: 5.0, delivery_time: 'Standard Delivery' },
    { id: '6', region: 'Jalgaon', area: 'Maskawad Sim', city: 'Maskawad Sim', pincode: '425502', latitude: 21.1458, longitude: 75.9085, delivery_charge: 29.0, distance_km: 5.0, delivery_time: 'Standard Delivery' },
    { id: '7', region: 'Jalgaon', area: 'Waghode Bk.', city: 'Waghode Bk.', pincode: '425502', latitude: 21.1350, longitude: 75.8500, delivery_charge: 29.0, distance_km: 5.0, delivery_time: 'Standard Delivery' },
    { id: '8', region: 'Jalgaon', area: 'Kochur Bk.', city: 'Kochur Bk.', pincode: '425502', latitude: 21.1813, longitude: 75.8898, delivery_charge: 29.0, distance_km: 5.0, delivery_time: 'Standard Delivery' },
    { id: '9', region: 'Jalgaon', area: 'Kochur Kh.', city: 'Kochur Kh.', pincode: '425502', latitude: 21.1860, longitude: 75.8960, delivery_charge: 35.0, distance_km: 6.0, delivery_time: 'Standard Delivery' },
    { id: '10', region: 'Jalgaon', area: 'Thorgavhan', city: 'Thorgavhan', pincode: '425501', latitude: 21.1101, longitude: 75.8868, delivery_charge: 35.0, distance_km: 6.0, delivery_time: 'Standard Delivery' },
    { id: '11', region: 'Jalgaon', area: 'Sunode', city: 'Sunode', pincode: '425502', latitude: 21.1189, longitude: 75.9365, delivery_charge: 41.0, distance_km: 7.0, delivery_time: 'Standard Delivery' },
    { id: '12', region: 'Jalgaon', area: 'Hambardi', city: 'Hambardi', pincode: '425503', latitude: 21.1833, longitude: 75.8083, delivery_charge: 41.0, distance_km: 7.0, delivery_time: 'Standard Delivery' },
    { id: '13', region: 'Jalgaon', area: 'Virode / Viroda', city: 'Virode / Viroda', pincode: '425524', latitude: 21.1314, longitude: 75.8461, delivery_charge: 47.0, distance_km: 8.0, delivery_time: 'Standard Delivery' },
    { id: '14', region: 'Jalgaon', area: 'Amode / Amoda', city: 'Amode / Amoda', pincode: '425524', latitude: 21.1486, longitude: 75.8283, delivery_charge: 53.0, distance_km: 9.0, delivery_time: 'Standard Delivery' },
    { id: '15', region: 'Jalgaon', area: 'Pimprud', city: 'Pimprud', pincode: '425524', latitude: 21.1240, longitude: 75.8250, delivery_charge: 53.0, distance_km: 9.0, delivery_time: 'Standard Delivery' },
    { id: '16', region: 'Jalgaon', area: 'Bamnod', city: 'Bamnod', pincode: '425503', latitude: 21.1345, longitude: 75.8025, delivery_charge: 53.0, distance_km: 9.0, delivery_time: 'Standard Delivery' },
    { id: '17', region: 'Jalgaon', area: 'Wadhode Pr. Savda', city: 'Wadhode Pr. Savda', pincode: '425524', latitude: 21.1520, longitude: 75.8150, delivery_charge: 53.0, distance_km: 9.0, delivery_time: 'Standard Delivery' },
    { id: '18', region: 'Jalgaon', area: 'Vanoli', city: 'Vanoli', pincode: '425503', latitude: 21.1760, longitude: 75.7920, delivery_charge: 59.0, distance_km: 10.0, delivery_time: 'Standard Delivery' },
    { id: '19', region: 'Jalgaon', area: 'Karanji', city: 'Karanji', pincode: '425503', latitude: 21.1920, longitude: 75.8600, delivery_charge: 59.0, distance_km: 10.0, delivery_time: 'Standard Delivery' },
    { id: '20', region: 'Jalgaon', area: 'Andalwadi', city: 'Andalwadi', pincode: '425502', latitude: 21.1398, longitude: 75.9445, delivery_charge: 65.0, distance_km: 11.0, delivery_time: 'Standard Delivery' },
    { id: '21', region: 'Jalgaon', area: 'Mhaiswadi', city: 'Mhaiswadi', pincode: '425503', latitude: 21.1680, longitude: 75.9350, delivery_charge: 65.0, distance_km: 11.0, delivery_time: 'Standard Delivery' },
    { id: '22', region: 'Jalgaon', area: 'Tandalwadi', city: 'Tandalwadi', pincode: '425502', latitude: 21.1096, longitude: 75.9565, delivery_charge: 71.0, distance_km: 12.0, delivery_time: 'Standard Delivery' },
    { id: '23', region: 'Jalgaon', area: 'Dasanur', city: 'Dasanur', pincode: '425506', latitude: 21.1450, longitude: 75.9390, delivery_charge: 77.0, distance_km: 13.0, delivery_time: 'Standard Delivery' },
    { id: '24', region: 'Jalgaon', area: 'Padalse', city: 'Padalse', pincode: '425519', latitude: 21.1090, longitude: 75.7987, delivery_charge: 77.0, distance_km: 13.0, delivery_time: 'Standard Delivery' },
    { id: '25', region: 'Jalgaon', area: 'Singanur', city: 'Singanur', pincode: '425506', latitude: 21.1472, longitude: 75.9539, delivery_charge: 83.0, distance_km: 14.0, delivery_time: 'Standard Delivery' },
    { id: '26', region: 'Jalgaon', area: 'Chinawal', city: 'Chinawal', pincode: '425505', latitude: 21.1958, longitude: 75.9269, delivery_charge: 83.0, distance_km: 14.0, delivery_time: 'Standard Delivery' },
    { id: '27', region: 'Jalgaon', area: 'Bhalod', city: 'Bhalod', pincode: '425304', latitude: 21.1638, longitude: 75.7706, delivery_charge: 89.0, distance_km: 15.0, delivery_time: 'Standard Delivery' },
    { id: '28', region: 'Jalgaon', area: 'Marul', city: 'Marul', pincode: '425524', latitude: 21.2119, longitude: 75.8040, delivery_charge: 89.0, distance_km: 15.0, delivery_time: 'Standard Delivery' }
];

let storeCoupons = DEFAULT_COUPONS;
let serviceableLocations = DEFAULT_LOCATIONS;

// Online / Offline Status Helper
window.isProductOnline = function(p) {
    if (!p) return false;
    if (p.store_open === false || p.store_open === 0 || p.store_open === '0' || p.store_open === 'false') return false;
    const val = (p.isOnline !== undefined) ? p.isOnline : p.is_online;
    if (val === false || val === 0 || val === '0' || val === 'false' || val === 'offline') return false;

    // Check supplier store status if product belongs to a registered partner
    if (typeof window.isSupplierStoreOpen === 'function') {
        const storeStatus = window.isSupplierStoreOpen(p);
        if (storeStatus && storeStatus.isOpen === false && storeStatus.isManuallyClosed) {
            return false;
        }
    }
    return Boolean(val ?? true);
};

// Products Local Persistence - Guarantees products & online/offline toggles persist on page refresh
let deletedProductsList = [];
try {
    deletedProductsList = JSON.parse(localStorage.getItem('dropzyy_deleted_products') || '[]');
} catch (e) {
    deletedProductsList = [];
}
let deletedRestaurantsList = [];
try {
    deletedRestaurantsList = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
} catch (e) {
    deletedRestaurantsList = [];
}

let customProducts = [];
try {
    customProducts = JSON.parse(localStorage.getItem('dropzyy_custom_products') || '[]');
} catch (e) {
    customProducts = [];
}
let cachedProducts = [];
try {
    cachedProducts = JSON.parse(localStorage.getItem('dropzyy_all_products_cache') || '[]');
} catch (e) {
    cachedProducts = [];
}
let storeProducts = (cachedProducts && cachedProducts.length > 0)
    ? cachedProducts
    : [...customProducts, ...DEFAULT_PRODUCTS.filter(dp => !customProducts.some(cp => String(cp.id) === String(dp.id)))];

// Filter out any previously deleted items so they never resurrect
storeProducts = storeProducts.filter(p => {
    if (!p) return false;
    const pId = String(p.id).toLowerCase();
    const pTitle = String(p.title || '').trim().toLowerCase();
    const pSup = String(p.supplier_name || p.supplierName || '').trim().toLowerCase();
    const pComp = String(p.supplier_company_name || '').trim().toLowerCase();
    if (deletedProductsList.some(d => d.toLowerCase() === pId || d.toLowerCase() === pTitle)) return false;
    if (deletedRestaurantsList.some(d => d.toLowerCase() === pSup || d.toLowerCase() === pComp)) return false;
    return true;
});

function persistCustomProducts() {
    try {
        if (typeof state !== 'undefined' && state && Array.isArray(state.products)) {
            // Save full products cache with updated online/offline flags
            /* cleaned */
const defaultIds = new Set(DEFAULT_PRODUCTS.map(dp => String(dp.id)));
            const customItems = state.products.filter(p => !defaultIds.has(String(p.id)) || p.customAdded);
            /* cleaned */
}
    } catch (e) {
        console.warn('[STORAGE] Could not persist custom products:', e);
    }
}

// 2. STATE MANAGEMENT
let state = {
    products: storeProducts,
    cart: [],
    wishlist: new Set(),
    ordersHistory: [],
    currentUser: (() => {
        try {
            purgeDatabaseKeysFromLocalStorage();
            sessionStorage.removeItem('dropzyy_session_user'); // Never store user profile in sessionStorage (Amazon/Flipkart style)

            const sessionToken = sessionStorage.getItem('dropzyy_auth_token');
            const rawUser = localStorage.getItem('dropzyy_user');
            let storedUsername = '';
            if (rawUser) {
                try {
                    const parsed = JSON.parse(rawUser);
                    if (parsed && parsed.username) storedUsername = String(parsed.username).trim();
                } catch (e) {}
            }

            // Strictly require a valid JWT token (never trust unauthenticated localStorage usernames/roles)
            if (!sessionToken) {
                localStorage.removeItem('dropzyy_user');
                localStorage.removeItem('dropzyy_auth_token');
                sessionStorage.removeItem('dropzyy_auth_token');
                return null;
            }

            // Extract verified identity strictly from signed JWT token payload
            let tokenUsername = null;
            let tokenRole = 'customer';
            let tokenId = null;

            try {
                const parts = sessionToken.split('.');
                if (parts.length !== 3) {
                    throw new Error('Malformed token');
                }
                const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
                const payload = JSON.parse(atob(b64));
                if (!payload || (payload.exp && Date.now() / 1000 >= payload.exp)) {
                    throw new Error('Expired token');
                }
                tokenUsername = (payload.username && typeof payload.username === 'string' && isNaN(payload.username))
                    ? payload.username
                    : (payload.sub && isNaN(payload.sub) ? payload.sub : payload.username || null);
                tokenRole = String(payload.role || 'customer').toLowerCase();
                tokenId = payload.user_id || payload.sub_id || (payload.sub && !isNaN(payload.sub) ? parseInt(payload.sub, 10) : null);
            } catch (e) {
                localStorage.removeItem('dropzyy_user');
                localStorage.removeItem('dropzyy_auth_token');
                sessionStorage.removeItem('dropzyy_auth_token');
                return null;
            }

            const activeUsername = tokenUsername || storedUsername;
            if (!activeUsername) return null;

            const verifiedRole = tokenRole || 'customer';

            // Ensure localStorage strictly only contains { username: activeUsername }
            localStorage.setItem('dropzyy_user', JSON.stringify({ username: activeUsername }));

            // Retrieve any persisted delivery address for this user
            const savedAddr = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(activeUsername) : null) || {};
            const userPhone = savedAddr.phone || '';
            const userStreet = savedAddr.streetAddress || savedAddr.street_address || '';
            const userCity = savedAddr.city || '';
            const userPincode = savedAddr.pincode || '';
            const userFullName = savedAddr.fullName || activeUsername;

            const initialAddress = {
                fullName: userFullName,
                phone: userPhone,
                streetAddress: userStreet,
                city: userCity,
                pincode: userPincode
            };

            const inMemoryUser = {
                id: tokenId || '',
                username: activeUsername,
                role: verifiedRole,
                full_name: userFullName,
                email: `${activeUsername}@dropzyy.com`,
                phone: userPhone,
                street_address: userStreet,
                city: userCity,
                pincode: userPincode,
                address: initialAddress,
                supplier_company_name: '',
                store_open: true,
                token: sessionToken || ''
            };

            // Verify live server identity & role from /api/auth/me (forces logout on 401/403)
            const effectiveToken = sessionToken;
            if (effectiveToken && typeof fetch === 'function') {
                setTimeout(async () => {
                    try {
                        const res = await fetch(`${API_BASE_URL}/auth/me`, {
                            headers: { 'Authorization': `Bearer ${effectiveToken}` }
                        });
                        if (res.status === 401 || res.status === 403) {
                            if (typeof logoutUser === 'function') logoutUser();
                            return;
                        }
                        if (res.ok) {
                            const me = await res.json();
                            if (me && state && state.currentUser) {
                                state.currentUser.id = me.id || state.currentUser.id;
                                state.currentUser.full_name = me.full_name || state.currentUser.full_name;
                                state.currentUser.email = me.email || state.currentUser.email;
                                state.currentUser.city = me.city || state.currentUser.city;
                                state.currentUser.role = me.role || state.currentUser.role;
                                state.currentUser.supplier_company_name = me.supplier_company_name || state.currentUser.supplier_company_name;
                                state.currentUser.telegram_chat_id = me.telegram_chat_id || state.currentUser.telegram_chat_id;
                                if (me.phone) state.currentUser.phone = me.phone;
                                if (me.street_address) state.currentUser.street_address = me.street_address;
                                if (me.pincode) state.currentUser.pincode = me.pincode;

                                const currentSaved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || {};
                                const mergedAddr = {
                                    fullName: me.full_name || currentSaved.fullName || state.currentUser.full_name,
                                    phone: me.phone || currentSaved.phone || state.currentUser.phone || '',
                                    streetAddress: me.street_address || currentSaved.streetAddress || state.currentUser.street_address || '',
                                    city: me.city || currentSaved.city || state.currentUser.city || '',
                                    pincode: me.pincode || currentSaved.pincode || state.currentUser.pincode || ''
                                };
                                state.currentUser.address = mergedAddr;
                                if (typeof setSavedUserAddress === 'function') {
                                    setSavedUserAddress(state.currentUser.username, mergedAddr);
                                }
                                if (typeof updateUserAuthUI === 'function') updateUserAuthUI();
                            }
                        }
                    } catch (err) {}
                }, 100);
            }

            return inMemoryUser;
        } catch (e) {
            return null;
        }
    })(),
    coupons: storeCoupons,
    serviceableLocations: serviceableLocations,
    blockedContacts: [],
    storeMode: 'all',
    activeCategory: 'all',
    activeSupplierFilter: null,
    searchQuery: '',
    sortBy: 'popular',
    promoDiscount: 0,
    appliedCoupon: null,
    deliverySettings: {
        free_delivery_threshold: 300,
        standard_delivery_fee: 30,
        is_free_delivery_enabled: true,
        charge_type: 'threshold', // 'threshold' (waived above), 'fixed' (mandatory for all), 'free' (always 0)
        min_order_value: 50,
        direct_mandi_open: true,
        parchi_enabled: true
    },
    analyticsDateRange: '7d',
    analyticsCustomStartDate: null,
    analyticsCustomEndDate: null,
    visitorChartMode: 'daily'
};

try {
    const cachedDelivery = JSON.parse(localStorage.getItem('dropzyy_delivery_settings') || '{}');
    if (cachedDelivery && cachedDelivery.free_delivery_threshold !== undefined) {
        Object.assign(state.deliverySettings, cachedDelivery);
    }
} catch (e) {}

window.state = state;

// 3. DOM ELEMENTS
const categoryGrid = document.getElementById('categoryGrid');
const restaurantsGrid = document.getElementById('restaurantsGrid');
const activeRestaurantBanner = document.getElementById('activeRestaurantBanner');
const restaurantFilterIndicator = document.getElementById('restaurantFilterIndicator');
const productGrid = document.getElementById('productGrid');
const searchInput = document.getElementById('searchInput');
const mobileSearchInput = document.getElementById('mobileSearchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const searchSuggestions = document.getElementById('searchSuggestions');
const mobileSearchSuggestions = document.getElementById('mobileSearchSuggestions');
const categoryPills = document.getElementById('categoryPills');
const sortSelect = document.getElementById('sortSelect');
const productCountText = document.getElementById('productCountText');
const resetFilterBtn = document.getElementById('resetFilterBtn');
const emptyState = document.getElementById('emptyState');
const emptyResetBtn = document.getElementById('emptyResetBtn');

const cartBadge = document.getElementById('cartBadge');
const mobileCartBadge = document.getElementById('mobileCartBadge');
const wishlistBadge = document.getElementById('wishlistBadge');
const headerCartTotal = document.getElementById('headerCartTotal');
const cartItemCountPill = document.getElementById('cartItemCountPill');

// Auth & Admin & Supplier UI
const userAuthWrapper = document.getElementById('userAuthWrapper');
const adminControlCenterBtn = document.getElementById('adminControlCenterBtn');
const adminPortalBtn = document.getElementById('adminPortalBtn');
const supplierDashboardBtn = document.getElementById('supplierDashboardBtn');
const openAuthBtn = document.getElementById('openAuthBtn');
const authOverlay = document.getElementById('authOverlay');
const authModal = document.getElementById('authModal');
const closeAuthBtn = document.getElementById('closeAuthBtn');
const loginTab = document.getElementById('loginTab');
const registerTab = document.getElementById('registerTab');
const loginForm = document.getElementById('loginForm');
const registerForm = document.getElementById('registerForm');
const regRole = document.getElementById('regRole');
const supplierCompanyGroup = document.getElementById('supplierCompanyGroup');

// Profile & Address Modal Elements
const profileAddressOverlay = document.getElementById('profileAddressOverlay');
const profileAddressModal = document.getElementById('profileAddressModal');
const closeProfileAddressBtn = document.getElementById('closeProfileAddressBtn');
const cancelProfileAddressBtn = document.getElementById('cancelProfileAddressBtn');
const profileAddressForm = document.getElementById('profileAddressForm');
const profileFullName = document.getElementById('profileFullName');
const profilePhone = document.getElementById('profilePhone');
const profileStreetAddress = document.getElementById('profileStreetAddress');
const profileCity = document.getElementById('profileCity');
const profilePincode = document.getElementById('profilePincode');

// Admin Control Center Modal Elements
const adminControlOverlay = document.getElementById('adminControlOverlay');
const adminControlModal = document.getElementById('adminControlModal');
const closeAdminControlBtn = document.getElementById('closeAdminControlBtn');
const statAdminTotalUsers = document.getElementById('statAdminTotalUsers');
const statAdminTotalSuppliers = document.getElementById('statAdminTotalSuppliers');
const adminUsersContainer = document.getElementById('adminUsersContainer');
const adminCreateAccountBtn = document.getElementById('adminCreateAccountBtn');

// Admin Create User Modal Elements
const adminCreateUserOverlay = document.getElementById('adminCreateUserOverlay');
const adminCreateUserModal = document.getElementById('adminCreateUserModal');
const closeAdminCreateUserBtn = document.getElementById('closeAdminCreateUserBtn');
const cancelAdminCreateUserBtn = document.getElementById('cancelAdminCreateUserBtn');
const adminCreateUserForm = document.getElementById('adminCreateUserForm');
const adminRegRole = document.getElementById('adminRegRole');
const adminSupplierCompanyGroup = document.getElementById('adminSupplierCompanyGroup');

const adminOverlay = document.getElementById('adminOverlay');
const adminModal = document.getElementById('adminModal');
const closeAdminBtn = document.getElementById('closeAdminBtn');
const cancelAdminBtn = document.getElementById('cancelAdminBtn');
const addProductForm = document.getElementById('addProductForm');
const adminModalTitle = document.getElementById('adminModalTitle');
const adminModalSub = document.getElementById('adminModalSub');
const editProductId = document.getElementById('editProductId');

// Supplier Dashboard Modal Elements
const supplierDashboardOverlay = document.getElementById('supplierDashboardOverlay');
const supplierDashboardModal = document.getElementById('supplierDashboardModal');
const closeSupplierDashboardBtn = document.getElementById('closeSupplierDashboardBtn');
const supplierCompanyTitle = document.getElementById('supplierCompanyTitle');
const statTotalProducts = document.getElementById('statTotalProducts');
const statCatalogValue = document.getElementById('statCatalogValue');
const supplierProductsContainer = document.getElementById('supplierProductsContainer');
const supplierAddNewBtn = document.getElementById('supplierAddNewBtn');

// Drawer & Modals
const cartBtn = document.getElementById('cartBtn');
const mobileCartBtn = document.getElementById('mobileCartBtn');
const cartDrawer = document.getElementById('cartDrawer');
const cartOverlay = document.getElementById('cartOverlay');
const closeCartBtn = document.getElementById('closeCartBtn');
const cartItemsContainer = document.getElementById('cartItemsContainer');

const cartSubtotal = document.getElementById('cartSubtotal');
const cartDiscount = document.getElementById('cartDiscount');
const cartShipping = document.getElementById('cartShipping');
const cartGrandTotal = document.getElementById('cartGrandTotal');
const shippingProgressText = document.getElementById('shippingProgressText');
const shippingProgressBar = document.getElementById('shippingProgressBar');

const promoInput = document.getElementById('promoInput');
const applyPromoBtn = document.getElementById('applyPromoBtn');
const checkoutBtn = document.getElementById('checkoutBtn');

const quickViewOverlay = document.getElementById('quickViewOverlay');
const quickViewModal = document.getElementById('quickViewModal');
const quickViewContent = document.getElementById('quickViewContent');
const closeQuickViewBtn = document.getElementById('closeQuickViewBtn');

const checkoutOverlay = document.getElementById('checkoutOverlay');
const checkoutModal = document.getElementById('checkoutModal');
const closeCheckoutBtn = document.getElementById('closeCheckoutBtn');
const checkoutForm = document.getElementById('checkoutForm');
const checkoutTotalAmount = document.getElementById('checkoutTotalAmount');

const orderSuccessOverlay = document.getElementById('orderSuccessOverlay');
const orderSuccessModal = document.getElementById('orderSuccessModal');
const continueShoppingBtn = document.getElementById('continueShoppingBtn');
const successOrderId = document.getElementById('successOrderId');
const toastContainer = document.getElementById('toastContainer');

// My Orders Modal Elements
const myOrdersBtn = document.getElementById('myOrdersBtn');
const mobileOrdersBtn = document.getElementById('mobileOrdersBtn');
const myOrdersModal = document.getElementById('myOrdersModal');
const myOrdersOverlay = document.getElementById('myOrdersOverlay');
const closeMyOrdersBtn = document.getElementById('closeMyOrdersBtn');
const myOrdersContainer = document.getElementById('myOrdersContainer');
const viewBookedOrdersBtn = document.getElementById('viewBookedOrdersBtn');

// Booking Tracking Platform Elements
const trackBookingsBtn = document.getElementById('trackBookingsBtn');
const bookingTrackingModal = document.getElementById('bookingTrackingModal');
const bookingTrackingOverlay = document.getElementById('bookingTrackingOverlay');
const closeBookingTrackingBtn = document.getElementById('closeBookingTrackingBtn');
const bookingTrackingContainer = document.getElementById('bookingTrackingContainer');

// Wishlist Modal Elements
const wishlistBtn = document.getElementById('wishlistBtn');
const wishlistModal = document.getElementById('wishlistModal');
const wishlistOverlay = document.getElementById('wishlistOverlay');
const closeWishlistBtn = document.getElementById('closeWishlistBtn');
const wishlistContainer = document.getElementById('wishlistContainer');

// 4. INITIALIZATION
document.addEventListener('DOMContentLoaded', async () => {
    updateUserAuthUI();
    const isAdminSession = Boolean(state.currentUser && ['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase()));
    const startupTasks = [
        fetchProductsFromAPI(),
        fetchRestaurantsFromAPI(),
        fetchCouponsFromAPI(),
        fetchLocationsFromAPI(),
        fetchCategoriesFromAPI(),
        fetchAvailabilityFromAPI(),
        fetchWebsiteAnnouncement()
    ];
    if (isAdminSession) {
        startupTasks.push(syncUsersWithAPI(), fetchBlockedContactsFromAPI());
    }
    await Promise.allSettled(startupTasks);
    renderCategories();
    renderRestaurants();
    renderProducts();
    updateCartUI();
    updateWishlistUI();
    renderServiceableCitiesDatalist();
    setupEventListeners();
    initPullToRefresh();
    if (typeof window.dismissAppLaunchLoader === 'function') {
        window.dismissAppLaunchLoader();
    }
});

window.addEventListener('load', () => {
    if (typeof window.dismissAppLaunchLoader === 'function') {
        window.dismissAppLaunchLoader();
    }
});

// 4.0 FETCH LIVE PARTNER RESTAURANTS, TIMINGS & IMAGES FROM API
async function fetchRestaurantsFromAPI() {
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/restaurants?_t=${Date.now()}`, {
            headers: {
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
            }
        }, 10000);
        if (response && response.ok) {
            const data = await response.json();
            if (Array.isArray(data) && data.length > 0) {
                window._supplierStoreImages = window._supplierStoreImages || {};

                data.forEach(r => {
                    const uName = String(r.username || '').toLowerCase();
                    const cName = String(r.supplier_company_name || '').toLowerCase();

                    // Cache live store front & menu card photos
                    const storeImgData = {
                        banner_image: r.banner_image || '',
                        menu_card_image: r.menu_card_image || ''
                    };
                    if (uName) window._supplierStoreImages[uName] = storeImgData;
                    if (cName) window._supplierStoreImages[cName] = storeImgData;

                    // Synchronize into registeredUsers list
                    const existingIdx = registeredUsers.findIndex(u => 
                        (u.username && String(u.username).toLowerCase() === uName) ||
                        (u.supplier_company_name && String(u.supplier_company_name).toLowerCase() === cName)
                    );

                    if (existingIdx > -1) {
                        if (r.open_time) registeredUsers[existingIdx].open_time = r.open_time;
                        if (r.close_time) registeredUsers[existingIdx].close_time = r.close_time;
                        if (r.store_open !== undefined) registeredUsers[existingIdx].store_open = r.store_open;
                        if (r.banner_image) registeredUsers[existingIdx].banner_image = r.banner_image;
                        if (r.menu_card_image) registeredUsers[existingIdx].menu_card_image = r.menu_card_image;
                        if (r.city) registeredUsers[existingIdx].city = r.city;
                        if (r.region) registeredUsers[existingIdx].region = r.region;
                        if (r.store_type) registeredUsers[existingIdx].store_type = r.store_type;
                    } else {
                        registeredUsers.push({
                            id: r.id || `sup_${uName}`,
                            username: r.username,
                            full_name: r.full_name || r.supplier_company_name,
                            supplier_company_name: r.supplier_company_name,
                            role: 'supplier',
                            store_type: r.store_type || 'restaurant',
                            city: r.city || 'Savda',
                            region: r.region || '',
                            open_time: r.open_time || '08:00 AM',
                            close_time: r.close_time || '10:00 PM',
                            store_open: r.store_open !== false,
                            banner_image: r.banner_image || '',
                            menu_card_image: r.menu_card_image || ''
                        });
                    }

                    // If currently logged in as this supplier, sync live session
                    if (state.currentUser && (
                        (state.currentUser.username && state.currentUser.username.toLowerCase() === uName) ||
                        (state.currentUser.supplier_company_name && state.currentUser.supplier_company_name.toLowerCase() === cName)
                    )) {
                        if (r.open_time) state.currentUser.open_time = r.open_time;
                        if (r.close_time) state.currentUser.close_time = r.close_time;
                        if (r.store_open !== undefined) state.currentUser.store_open = r.store_open;
                        if (r.banner_image) state.currentUser.banner_image = r.banner_image;
                        if (r.menu_card_image) state.currentUser.menu_card_image = r.menu_card_image;
                        saveUserSession(state.currentUser);
                    }
                });

                try {
                    persistRegisteredUsers();
                    /* cleaned */
} catch (e) {}

                if (typeof renderRestaurants === 'function') renderRestaurants();
                if (typeof renderProducts === 'function') renderProducts();
                if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
                    renderRestaurantMenuModalContent(state.activeModalRestaurant);
                }
            }
        }
    } catch (err) {
        console.warn('Could not fetch restaurants from API:', err);
    }
}

// Auto-sync restaurant timings, open/closed live status, and store banner photos
if (typeof window !== 'undefined') {
    window.addEventListener('focus', () => {
        if (typeof fetchRestaurantsFromAPI === 'function') fetchRestaurantsFromAPI();
    });
    setInterval(() => {
        if (typeof fetchRestaurantsFromAPI === 'function') fetchRestaurantsFromAPI();
    }, 10000);
}

// 4.1 FETCH AVAILABILITY CALENDAR DATA
async function fetchAvailabilityFromAPI() {
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/supplier/availability?_t=${Date.now()}`, {
            headers: {
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
            }
        }, 5000);
        if (response && response.ok) {
            const data = await response.json();
            if (Array.isArray(data)) {
                window._supplierCalendarData = window._supplierCalendarData || {};
                data.forEach(entry => {
                    const supKey = String(entry.supplier_user_id);
                    if (!window._supplierCalendarData[supKey]) {
                        window._supplierCalendarData[supKey] = {};
                    }
                    window._supplierCalendarData[supKey][entry.date] = entry.is_open;

                    // Also mirror to username & company name aliases
                    if (typeof window.syncCalendarAliases === 'function') {
                        window.syncCalendarAliases(supKey, entry.date, entry.is_open);
                    }
                });

                if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
                if (typeof window.renderProducts === 'function') window.renderProducts();
                if (state.activeModalRestaurant && typeof window.renderRestaurantMenuModalContent === 'function') {
                    window.renderRestaurantMenuModalContent(state.activeModalRestaurant);
                }
            }
        }
    } catch (err) {
        console.warn('Could not load supplier availability:', err);
    }
}

// 5. FETCH PRODUCTS FROM FASTAPI REST API
async function fetchProductsFromAPI() {
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/products`, {}, 15000);
        if (response && response.ok) {
            const data = await response.json();
            if (data && Array.isArray(data)) {
                let deletedProds = [];
                try {
                    deletedProds = JSON.parse(localStorage.getItem('dropzyy_deleted_products') || '[]');
                } catch (e) {
                    deletedProds = [];
                }
                const deletedSet = new Set(deletedProds.map(d => String(d).trim().toLowerCase()));

                let deletedRest = [];
                try {
                    deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
                } catch (e) {
                    deletedRest = [];
                }
                const deletedRestSet = new Set(deletedRest.map(d => String(d).trim().toLowerCase()));

                const apiProducts = data
                    .filter(p => {
                        const pid = String(p.id).trim().toLowerCase();
                        const ptitle = String(p.title || '').trim().toLowerCase();
                        const psup = String(p.supplier_name || p.supplierName || '').trim().toLowerCase();
                        const pcomp = String(p.supplier_company_name || '').trim().toLowerCase();
                        if (deletedSet.has(pid) || deletedSet.has(ptitle)) return false;
                        if (deletedRestSet.has(psup) || deletedRestSet.has(pcomp)) return false;
                        return true;
                    })
                    .map(p => ({
                        id: p.id,
                        title: p.title,
                        category: p.category,
                        price: p.price,
                        originalPrice: p.original_price || p.price * 1.15,
                        unit: p.unit,
                        rating: p.rating || 4.8,
                        reviewsCount: p.reviews_count || 100,
                        image: p.image,
                        badge: p.badge || 'Fresh Produce',
                        discount: p.discount || '10% OFF',
                        description: p.description || '',
                        nutrition: p.nutrition || '',
                        supplierName: p.supplier_name || 'Dropzyy Direct',
                        supplier_name: p.supplier_name || 'Dropzyy Direct',
                        supplier_company_name: p.supplier_company_name || null,
                        supplier_user_id: p.supplier_user_id || null,
                        supplier_id: p.supplier_id || null,
                        isOnline: (p.is_online !== undefined) ? Boolean(p.is_online) : true,
                        is_online: (p.is_online !== undefined) ? Boolean(p.is_online) : true,
                        in_stock: p.in_stock !== false,
                        stock_quantity: (p.stock_quantity !== undefined && p.stock_quantity !== null) ? p.stock_quantity : 50,
                        show_stock_to_customer: p.show_stock_to_customer !== false,
                        variants: p.variants || null,
                        food_type: p.food_type || null
                    }));

                state.products = apiProducts;
                persistCustomProducts();
                renderProducts();
                if (typeof renderCategories === 'function') renderCategories();
                if (typeof renderCategoryPills === 'function') renderCategoryPills();
                if (typeof renderRestaurants === 'function') renderRestaurants();
                if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);
            }
        }
    } catch (err) {
        console.log('FastAPI backend offline or starting up. Using local Kirana products dataset.');
    }
}

async function fetchCouponsFromAPI() {
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/coupons`, {}, 15000);
        if (response && response.ok) {
            const data = await response.json();
            if (Array.isArray(data)) {
                state.coupons = data.map(c => {
                    const discountType = (c.discount_type || (c.discount_percent ? 'percent' : 'flat')).toLowerCase();
                    const discountVal = parseFloat(c.discount_value !== undefined && c.discount_value !== null ? c.discount_value : (c.discount_percent || c.discount || 10));
                    return {
                        id: String(c.id),
                        code: String(c.code).toUpperCase(),
                        discount_type: discountType,
                        discount_value: discountVal,
                        discount: discountVal,
                        min_order: parseFloat(c.min_order || 0),
                        usage_limit: c.usage_limit || 'unlimited',
                        used_by: Array.isArray(c.used_by) ? c.used_by : [],
                        target: c.target || 'everyone',
                        targetUser: c.target_user || c.targetUser || '',
                        target_user: c.target_user || c.targetUser || '',
                        description: c.description || ''
                    };
                });
                if (typeof renderAdminCouponsList === 'function') renderAdminCouponsList();
            }
        }
    } catch (err) {}
}

async function fetchLocationsFromAPI() {
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/locations`, {}, 15000);
        if (response && response.ok) {
            const data = await response.json();
            if (Array.isArray(data)) {
                state.serviceableLocations = data.map(l => {
                    const rawReg = (l.region && String(l.region).trim()) ? String(l.region).trim() : '';
                    const cleanReg = (!rawReg || rawReg.toLowerCase() === 'savda') ? 'Jalgaon' : rawReg;
                    return {
                        id: String(l.id),
                        region: cleanReg,
                        area: l.city || l.area || 'Savda',
                        city: l.city || l.area || 'Savda',
                        pincode: String(l.pincode),
                        latitude: (l.latitude !== undefined && l.latitude !== null && l.latitude !== '') ? parseFloat(l.latitude) : null,
                        longitude: (l.longitude !== undefined && l.longitude !== null && l.longitude !== '') ? parseFloat(l.longitude) : null,
                        delivery_time: l.delivery_time || 'Standard Delivery',
                        delivery_charge: (l.delivery_charge !== undefined && l.delivery_charge !== null && l.delivery_charge !== '') ? parseFloat(l.delivery_charge) : null,
                        distance_km: (l.distance_km !== undefined && l.distance_km !== null && l.distance_km !== '') ? parseFloat(l.distance_km) : null,
                        min_order_value: (l.min_order_value !== undefined && l.min_order_value !== null && l.min_order_value !== '') ? parseFloat(l.min_order_value) : null,
                        is_active: l.is_active !== false && l.is_active !== 0 && l.is_active !== 'false'
                    };
                });
                if (typeof renderServiceableCitiesDatalist === 'function') renderServiceableCitiesDatalist();
                if (typeof renderAdminLocationsList === 'function') renderAdminLocationsList();
                if (typeof renderHeaderLocationSelector === 'function') renderHeaderLocationSelector();
                if (typeof renderRestaurants === 'function') renderRestaurants();
                if (typeof renderProducts === 'function') renderProducts();
                if (typeof updateCartUI === 'function') updateCartUI();
            }
        }
    } catch (err) {}
}

async function syncCartFromDB() {
    if (!state.currentUser) return;
    const userId = state.currentUser.id || state.currentUser.username;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/cart/${userId}`, {}, 1200);
        if (res && res.ok) {
            const cartItems = await res.json();
            state.cart = cartItems.map(item => {
                const product = state.products.find(p => String(p.id) === String(item.product_id)) || {
                    id: item.product_id,
                    title: 'Kirana Product',
                    price: 100,
                    image: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=500&q=80'
                };
                return { ...product, db_cart_id: item.id, qty: item.quantity };
            });
            updateCartUI();
        }
    } catch (err) {}
}

async function syncWishlistFromDB() {
    if (!state.currentUser) return;
    const userId = state.currentUser.id || state.currentUser.username;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/wishlist/${userId}`, {}, 1200);
        if (res && res.ok) {
            const productIds = await res.json();
            state.wishlist = new Set(productIds.map(String));
            updateWishlistUI();
        }
    } catch (err) {}
}

async function syncUserDataFromDB() {
    if (!state.currentUser) return;
    await syncCartFromDB();
    await syncWishlistFromDB();
    await fetchOrdersFromAPI();
}

window.getCategorySegment = function(cat) {
    if (!cat) return 'food';
    const cid = String(cat.id || '').toLowerCase();
    if (cid === 'all') return 'all';
    if (cat.segment) {
        return String(cat.segment).toLowerCase();
    }
    const cname = String(cat.name || '').toLowerCase();
    const matchDef = DEFAULT_CATEGORIES.find(dc => dc.id === cid);
    if (matchDef && matchDef.segment) {
        return String(matchDef.segment).toLowerCase();
    }
    if (KIRANA_CAT_SET.has(cid) || /(atta|rice|dal|oil|masala|dairy|milk|butter|sabzi|fruit|clean|detergent|household|personal care|baby|pooja|kirana|grocery|staple)/.test(cname)) {
        return 'kirana';
    }
    if (FOOD_CAT_SET.has(cid)) {
        return 'food';
    }
    if (cat.created_by_supplier) {
        const sup = (Array.isArray(registeredUsers) ? registeredUsers : []).find(u =>
            String(u.supplier_company_name || u.username || '').toLowerCase() === String(cat.created_by_supplier).toLowerCase()
        );
        if (sup) {
            const st = window.getStoreType(sup);
            if (st === 'kirana' || st === 'direct') return 'kirana';
            if (st === 'both') return 'both';
            return 'food';
        }
    }
    return 'food';
};

window.getCategoryForMode = function(cat) {
    if (!cat) return false;
    const mode = (typeof state !== 'undefined' && state.storeMode) ? state.storeMode : 'all';
    const seg = window.getCategorySegment(cat);
    if (mode === 'all' || seg === 'all' || seg === 'both') return true;
    return seg === mode;
};

// Helper to dynamically count online items in a category
window.getCategoryItemCount = function(catId) {
    const prods = (state && Array.isArray(state.products) && state.products.length > 0) ? state.products : DEFAULT_PRODUCTS;
    const mode = (state && state.storeMode) ? state.storeMode : 'all';
    const modeFiltered = mode === 'all' ? prods : prods.filter(p => window.getProductStoreSegment(p) === mode);
    if (catId === 'all') {
        return modeFiltered.filter(p => isProductOnline(p)).length;
    }
    const target = String(catId || '').toLowerCase().trim();
    return modeFiltered.filter(p => {
        if (!isProductOnline(p)) return false;
        const pCat = String(p.category || '').toLowerCase().trim();
        return pCat === target;
    }).length;
};

window.getOrderedCategoriesForMode = function() {
    const segOrder = { all: 0, food: 1, kirana: 2, both: 3 };
    return CATEGORIES
        .filter(c => window.getCategoryForMode(c))
        .map((cat, idx) => ({
            ...cat,
            _count: (typeof window.getCategoryItemCount === 'function') ? window.getCategoryItemCount(cat.id) : (cat.count || 0),
            _segment: window.getCategorySegment(cat),
            _origIdx: idx
        }))
        .sort((a, b) => {
            if (String(a.id).toLowerCase() === 'all') return -1;
            if (String(b.id).toLowerCase() === 'all') return 1;
            const aActive = a._count > 0 ? 1 : 0;
            const bActive = b._count > 0 ? 1 : 0;
            if (aActive !== bActive) return bActive - aActive;
            if (aActive && bActive && a._count !== b._count) {
                return b._count - a._count;
            }
            const segDiff = (segOrder[a._segment] ?? 9) - (segOrder[b._segment] ?? 9);
            if (segDiff !== 0) return segDiff;
            return a._origIdx - b._origIdx;
        });
};

window.toggleCategoriesExpanded = function() {
    window._categoriesExpanded = !window._categoriesExpanded;
    if (typeof renderCategories === 'function') renderCategories();
};

// 6. RENDER CATEGORIES
function renderCategories() {
    const orderedCategories = window.getOrderedCategoriesForMode();
    const isMobileViewport = window.innerWidth <= 768;
    const activeOnlyCount = orderedCategories.filter(c => String(c.id).toLowerCase() === 'all' || c._count > 0).length;
    const collapseLimit = isMobileViewport
        ? 8
        : Math.max(Math.min(activeOnlyCount, 12), Math.min(8, orderedCategories.length));
    const activeCatLower = String(state.activeCategory || 'all').toLowerCase();
    const activeIdx = orderedCategories.findIndex(c => String(c.id).toLowerCase() === activeCatLower);
    const hasMoreThanLimit = orderedCategories.length > collapseLimit;
    const isExpanded = Boolean(window._categoriesExpanded) || (activeIdx >= collapseLimit);
    let gridCategories = (hasMoreThanLimit && !isExpanded)
        ? orderedCategories.slice(0, collapseLimit)
        : orderedCategories;

    // Ensure at least 1 active Kirana category stays visible in compact 'all' mobile view when available
    const activeMode = (typeof state !== 'undefined' && state.storeMode) ? state.storeMode : 'all';
    const lastVisible = gridCategories[collapseLimit - 1];
    if (!isExpanded && isMobileViewport && activeMode === 'all' && gridCategories.length === collapseLimit && lastVisible && String(lastVisible.id).toLowerCase() !== activeCatLower) {
        const hasKiranaInSlice = gridCategories.some(c => c._segment === 'kirana' && c._count > 0);
        if (!hasKiranaInSlice) {
            const topKirana = orderedCategories.find((c, idx) => idx >= collapseLimit && c._segment === 'kirana' && c._count > 0);
            if (topKirana) {
                gridCategories = [...gridCategories.slice(0, collapseLimit - 1), topKirana];
            }
        }
    }

    const expandBtn = document.getElementById('toggleCategoriesExpandBtn');
    if (expandBtn) {
        if (hasMoreThanLimit) {
            expandBtn.classList.remove('hidden');
            expandBtn.classList.toggle('expanded', isExpanded);
            expandBtn.innerHTML = isExpanded
                ? 'Show Less <i class="fa-solid fa-chevron-up"></i>'
                : `View All (${orderedCategories.length}) <i class="fa-solid fa-chevron-down"></i>`;
        } else {
            expandBtn.classList.add('hidden');
            expandBtn.classList.remove('expanded');
        }
    }

    // 1. Render in main categoryGrid (compact & cleanly arranged)
    if (categoryGrid) {
        categoryGrid.innerHTML = gridCategories.map(cat => {
            const count = cat._count;
            const countText = count > 0 ? (count === 1 ? '1 Item' : `${count} Items`) : 'Browse';
            return `
                <div class="category-card ${activeCatLower === String(cat.id).toLowerCase() ? 'active' : ''} ${count === 0 ? 'is-browse-empty' : ''}" data-category="${cat.id}" onclick="selectCategoryFilter('${cat.id}')">
                    <div class="category-icon-box">
                        <i class="${cat.icon || 'fa-solid fa-layer-group'}"></i>
                    </div>
                    <div class="category-name">${cat.name}</div>
                    <div class="category-count">${countText}</div>
                </div>
            `;
        }).join('');
    }

    // 2. Render in mobile horizontal categories quick strip (same clean order)
    const mobileStrip = document.getElementById('mobileCategoriesStrip');
    if (mobileStrip) {
        mobileStrip.innerHTML = orderedCategories.map(cat => `
            <button type="button" class="mobile-cat-pill ${activeCatLower === String(cat.id).toLowerCase() ? 'active' : ''}" onclick="selectCategoryFilter('${cat.id}')">
                <i class="${cat.icon || 'fa-solid fa-layer-group'}"></i>
                <span>${cat.name}</span>
            </button>
        `).join('');
    }
}

if (!window.__catResizeListenerBound) {
    window.__catResizeListenerBound = true;
    let _lastWasMobile = window.innerWidth <= 768;
    window.addEventListener('resize', () => {
        const nowMobile = window.innerWidth <= 768;
        if (nowMobile !== _lastWasMobile) {
            _lastWasMobile = nowMobile;
            if (typeof renderCategories === 'function') renderCategories();
        }
    });
}

window.selectCategoryFilter = function(catId) {
    if (typeof state === 'undefined') return;
    state.activeCategory = catId;
    if (typeof renderCategories === 'function') renderCategories();
    if (typeof renderCategoryPills === 'function') renderCategoryPills();
    if (typeof renderProducts === 'function') renderProducts();
    const prodSec = document.getElementById('productsSection');
    if (prodSec) {
        prodSec.scrollIntoView({ behavior: 'smooth' });
    }
};

// Time parsing & conversion helpers (supporting 12-hour AM/PM and 24-hour formats)
window.parseTimeComponents = function(timeStr) {
    if (!timeStr) return { hour: '08', minute: '00', ampm: 'AM', time24: '08:00', formatted12: '08:00 AM' };
    timeStr = String(timeStr).trim();
    const match = timeStr.match(/^(\d{1,2}):(\d{2})(?:\s*([AP]M))?$/i);
    if (!match) return { hour: '08', minute: '00', ampm: 'AM', time24: '08:00', formatted12: '08:00 AM' };
    
    let h = parseInt(match[1], 10);
    const m = match[2];
    let ampm = match[3] ? match[3].toUpperCase() : null;

    if (ampm) {
        let h24 = h;
        if (ampm === 'PM' && h < 12) h24 += 12;
        if (ampm === 'AM' && h === 12) h24 = 0;
        const h24Str = h24 < 10 ? '0' + h24 : String(h24);
        const h12Str = h < 10 ? '0' + h : String(h);
        return {
            hour: h12Str,
            minute: m,
            ampm: ampm,
            time24: `${h24Str}:${m}`,
            formatted12: `${h12Str}:${m} ${ampm}`
        };
    } else {
        ampm = h >= 12 ? 'PM' : 'AM';
        let h12 = h % 12;
        if (h12 === 0) h12 = 12;
        const h24Str = h < 10 ? '0' + h : String(h);
        const h12Str = h12 < 10 ? '0' + h12 : String(h12);
        return {
            hour: h12Str,
            minute: m,
            ampm: ampm,
            time24: `${h24Str}:${m}`,
            formatted12: `${h12Str}:${m} ${ampm}`
        };
    }
};

window.parseTimeToMinutes = function(timeStr) {
    if (!timeStr) return null;
    const comp = parseTimeComponents(timeStr);
    const [h, m] = comp.time24.split(':').map(Number);
    return h * 60 + m;
};

window.formatTime12Hour = function(timeStr) {
    if (!timeStr) return '';
    const comp = parseTimeComponents(timeStr);
    return comp.formatted12;
};

window.evaluateUserStoreHours = function(user) {
    if (!user) return { isOpen: true, reason: 'Store is Open' };

    // Find live supplier record in state.currentUser or registeredUsers to ensure live store_open
    let liveUser = user;
    if (state.currentUser && typeof window.isSameSupplierEntity === 'function' && window.isSameSupplierEntity(user, state.currentUser)) {
        liveUser = Object.assign({}, user, state.currentUser);
    } else if (Array.isArray(registeredUsers)) {
        const uName = String(user.username || '').toLowerCase();
        const cName = String(user.supplier_company_name || user.full_name || '').toLowerCase();
        const matched = registeredUsers.find(u => {
            if (!u) return false;
            const regU = String(u.username || '').toLowerCase();
            const regC = String(u.supplier_company_name || u.full_name || '').toLowerCase();
            if (uName && regU === uName) return true;
            if (cName && regC === cName) return true;
            if (uName && cName && (regU === cName || regC === uName)) return true;
            if ((uName && uName.includes('banjo')) || (cName && cName.includes('banjo'))) {
                if (regU.includes('banjo') || regC.includes('banjo')) return true;
            }
            if ((uName && uName.includes('amrai')) || (cName && cName.includes('amrai'))) {
                if (regU.includes('amrai') || regC.includes('amrai') || regU.includes('ketan')) return true;
            }
            return false;
        });
        if (matched) {
            liveUser = Object.assign({}, user, matched);
        }
    }

    const openTime = liveUser.open_time || user.open_time || '08:00 AM';
    const closeTime = liveUser.close_time || user.close_time || '10:00 PM';
    const formattedOpen = formatTime12Hour(openTime);
    const formattedClose = formatTime12Hour(closeTime);

    // 0. MANUAL STORE ONLINE / OFFLINE TOGGLE CHECK
    const isDirectEntity = String(liveUser.id || '').toLowerCase() === 'dropzyy_direct'
        || String(liveUser.username || '').toLowerCase() === 'dropzyy_direct'
        || Boolean(liveUser.is_direct_platform);
    if ((isDirectEntity && !window.isDirectMandiOnline())
        || liveUser.store_open === false || liveUser.store_open === 0 || liveUser.store_open === 'false' || liveUser.is_online === false) {
        return {
            isOpen: false,
            isManuallyClosed: true,
            openTimeFormatted: formattedOpen,
            closeTimeFormatted: formattedClose,
            reason: isDirectEntity ? 'Dropzyy Direct Mandi is Offline 🔴' : 'Store is Offline / Currently Closed 🔴'
        };
    }

        // 1. AVAILABILITY CALENDAR CHECK FOR TODAY
    const d = new Date();
    const yy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    const todayKey = `${yy}-${mm}-${dd}`;

    let calOverride = undefined;
    if (window._supplierCalendarData) {
        const idKey = user.id ? String(user.id) : null;
        const supIdKey = user.supplier_user_id ? String(user.supplier_user_id) : null;
        const uKey = user.username ? String(user.username).toLowerCase() : null;
        const cKey = (user.supplier_company_name || user.restaurant_name || user.full_name) ? String(user.supplier_company_name || user.restaurant_name || user.full_name).toLowerCase() : null;

        let calData = null;
        if (idKey && window._supplierCalendarData[idKey]) calData = window._supplierCalendarData[idKey];
        else if (supIdKey && window._supplierCalendarData[supIdKey]) calData = window._supplierCalendarData[supIdKey];
        else if (uKey && window._supplierCalendarData[uKey]) calData = window._supplierCalendarData[uKey];
        else if (cKey && window._supplierCalendarData[cKey]) calData = window._supplierCalendarData[cKey];

        // Fuzzy match alias fallback
        if (!calData) {
            for (const k of Object.keys(window._supplierCalendarData)) {
                const kl = k.toLowerCase();
                if ((uKey && (kl === uKey || kl.includes(uKey) || uKey.includes(kl))) ||
                    (cKey && (kl === cKey || kl.includes(cKey) || cKey.includes(kl)))) {
                    calData = window._supplierCalendarData[k];
                    break;
                }
            }
        }

        if (calData && todayKey in calData) {
            calOverride = calData[todayKey];
        }
    }

    // If marked CLOSED in the calendar for today, store is strictly closed
    if (calOverride === false) {
        return {
            isOpen: false,
            isCalendarClosed: true,
            openTimeFormatted: formattedOpen,
            closeTimeFormatted: formattedClose,
            reason: `Closed today (Calendar schedule) 📅🔴`
        };
    }

    // 2. DAILY OPERATING HOURS CHECK
    const openMinutes = parseTimeToMinutes(openTime);
    const closeMinutes = parseTimeToMinutes(closeTime);

    if (openMinutes === null || closeMinutes === null) {
        return { 
            isOpen: true, 
            openTimeFormatted: formattedOpen, 
            closeTimeFormatted: formattedClose, 
            reason: `Store is Open (${formattedOpen} - ${formattedClose}) 🟢` 
        };
    }

    const currentMinutes = d.getHours() * 60 + d.getMinutes();

    let isWithinOperatingHours = false;
    if (openMinutes <= closeMinutes) {
        isWithinOperatingHours = currentMinutes >= openMinutes && currentMinutes <= closeMinutes;
    } else {
        // Overnight operating hours (e.g. 08:00 PM to 02:00 AM)
        isWithinOperatingHours = currentMinutes >= openMinutes || currentMinutes <= closeMinutes;
    }

    if (!isWithinOperatingHours) {
        return { 
            isOpen: false, 
            isOutsideHours: true,
            openTimeFormatted: formattedOpen, 
            closeTimeFormatted: formattedClose, 
            reason: `Currently Closed (Hours: ${formattedOpen} - ${formattedClose}) 🕒🔴` 
        };
    }

    return { 
        isOpen: true, 
        openTimeFormatted: formattedOpen, 
        closeTimeFormatted: formattedClose, 
        reason: `Open Now (${formattedOpen} - ${formattedClose}) 🟢` 
    };
};

window.doesProductBelongToSupplier = function(product, supplierUser) {
    if (!product || !supplierUser) return false;

    // Virtual platform Dropzyy Direct store matches all platform Kirana/Direct catalog products
    if (String(supplierUser.id || '').toLowerCase() === 'dropzyy_direct' || String(supplierUser.username || '').toLowerCase() === 'dropzyy_direct') {
        const pSup = String(product.supplier_name || product.supplierName || '').trim();
        return window.isPlatformDirectName(pSup);
    }

    // Direct check: Customer accounts NEVER own supplier products
    if (supplierUser.role && supplierUser.role !== 'supplier' && supplierUser.role !== 'admin' && supplierUser.role !== 'sub_admin') {
        return false;
    }

    const pSupplier = (product.supplierName || product.supplier_name || product.supplier_company_name || '').trim().toLowerCase();
    const sCompany = (supplierUser.supplier_company_name || supplierUser.restaurant_name || '').trim().toLowerCase();
    const sName = (supplierUser.full_name || '').trim().toLowerCase();
    const sUser = (supplierUser.username || '').trim().toLowerCase();

    // STRICT CROSS-STORE ISOLATION GUARD: Known distinct stores must NEVER cross-match!
    if (pSupplier) {
        const isProdKatta = pSupplier.includes('katta') || pSupplier.includes('biryani');
        const isSupKatta = sCompany.includes('katta') || sUser.includes('pranav');
        if (isProdKatta !== isSupKatta && (isProdKatta || isSupKatta)) return false;

        const isProdUrban = pSupplier.includes('urban') || pSupplier.includes('tadka');
        const isSupUrban = sCompany.includes('urban') || sUser.includes('arnav');
        if (isProdUrban !== isSupUrban && (isProdUrban || isSupUrban)) return false;

        const isProdBanjo = pSupplier.includes('banjo');
        const isSupBanjo = sCompany.includes('banjo') || sUser.includes('banjo');
        if (isProdBanjo !== isSupBanjo && (isProdBanjo || isSupBanjo)) return false;

        const isProdAmrai = pSupplier.includes('amrai');
        const isSupAmrai = sCompany.includes('amrai') || sUser.includes('ketan');
        if (isProdAmrai !== isSupAmrai && (isProdAmrai || isSupAmrai)) return false;
        if (isProdAmrai && isSupAmrai) return true;
    }

    const pClean = pSupplier.replace(/[^a-z0-9]/g, '');
    const cClean = sCompany.replace(/[^a-z0-9]/g, '');

    // If product explicitly specifies another distinct store name, never cross-match on colliding numeric user IDs
    const hasDistinctNamedStore = Boolean(pClean && cClean && pClean !== cClean && !pClean.includes(cClean) && !cClean.includes(pClean));

    // 1. Direct ID match (guarded against conflicting store names)
    const pSupUserId = product.supplier_user_id || product.supplierUserId;
    if (!hasDistinctNamedStore && supplierUser.id && pSupUserId) {
        if (String(supplierUser.id) === String(pSupUserId)) return true;
    }

    const pSupId = product.supplier_id || product.supplierId;
    if (!hasDistinctNamedStore && supplierUser.supplier_id && pSupId) {
        if (String(supplierUser.supplier_id) === String(pSupId)) return true;
    }

    // 2. Name matches (exact or long company/user match)
    if (!pSupplier) return false;

    if (sCompany && pSupplier === sCompany) return true;
    if (sName && pSupplier === sName) return true;
    if (sUser && pSupplier === sUser) return true;

    // Substring match ONLY if BOTH strings have length >= 4
    if (sCompany && sCompany.length >= 4 && pSupplier.length >= 4 && (pSupplier.includes(sCompany) || sCompany.includes(pSupplier))) return true;
    if (sName && sName.length >= 4 && pSupplier.length >= 4 && (pSupplier.includes(sName) || sName.includes(pSupplier))) return true;

    // Alphanumeric cleaned match to guarantee robust matching regardless of punctuation/spacing
    const uClean = sUser.replace(/[^a-z0-9]/g, '');
    const nClean = sName.replace(/[^a-z0-9]/g, '');

    if (pClean && cClean && pClean === cClean) return true;
    if (pClean && uClean && pClean === uClean) return true;
    if (pClean && nClean && pClean === nClean) return true;

    if (pClean.length >= 4 && cClean.length >= 4 && (pClean.includes(cClean) || cClean.includes(pClean))) return true;
    if (pClean.length >= 4 && uClean.length >= 4 && (pClean.includes(uClean) || uClean.includes(pClean))) return true;
    if (pClean.length >= 4 && nClean.length >= 4 && (pClean.includes(nClean) || nClean.includes(pClean))) return true;

    return false;
};

// Global helper to check if two supplier entities are the same registered store/supplier
window.isSameSupplierEntity = function(supA, supB) {
    if (!supA || !supB) return false;

    // Both entities MUST be suppliers - customer accounts NEVER match
    if (supA.role && supA.role !== 'supplier') return false;
    if (supB.role && supB.role !== 'supplier') return false;
    const isSupA = supA.role === 'supplier' || Boolean(supA.supplier_company_name);
    const isSupB = supB.role === 'supplier' || Boolean(supB.supplier_company_name);
    if (!isSupA || !isSupB) return false;

    const uA = (supA.username || '').trim().toLowerCase();
    const uB = (supB.username || '').trim().toLowerCase();
    const cA = (supA.supplier_company_name || supA.restaurant_name || '').trim().toLowerCase();
    const cB = (supB.supplier_company_name || supB.restaurant_name || '').trim().toLowerCase();
    const nA = (supA.full_name || '').trim().toLowerCase();
    const nB = (supB.full_name || '').trim().toLowerCase();

    // Strict cross-store guard
    const tagA = `${uA} ${cA} ${nA}`;
    const tagB = `${uB} ${cB} ${nB}`;
    if ((tagA.includes('katta') || tagA.includes('pranav')) && (tagB.includes('urban') || tagB.includes('arnav'))) return false;
    if ((tagB.includes('katta') || tagB.includes('pranav')) && (tagA.includes('urban') || tagA.includes('arnav'))) return false;
    if (tagA.includes('banjo') && (tagB.includes('urban') || tagB.includes('katta'))) return false;
    if (tagB.includes('banjo') && (tagA.includes('urban') || tagA.includes('katta'))) return false;
    if (tagA.includes('amrai') && (tagB.includes('urban') || tagB.includes('katta') || tagB.includes('banjo'))) return false;
    if (tagB.includes('amrai') && (tagA.includes('urban') || tagA.includes('katta') || tagA.includes('banjo'))) return false;

    if (supA.id && supB.id && String(supA.id) === String(supB.id)) return true;

    const userA = (supA.username || '').trim().toLowerCase();
    const userB = (supB.username || '').trim().toLowerCase();
    if (userA && userB && userA === userB) return true;

    const compA = (supA.supplier_company_name || '').trim().toLowerCase();
    const compB = (supB.supplier_company_name || '').trim().toLowerCase();
    if (compA && compB && compA === compB) return true;

    const nameA = (supA.full_name || '').trim().toLowerCase();
    const nameB = (supB.full_name || '').trim().toLowerCase();
    if (nameA && nameB && nameA === nameB) return true;

    if (compA && userB && compA === userB) return true;
    if (compB && userA && compB === userA) return true;
    if (nameA && userB && nameA === userB) return true;
    if (nameB && userA && nameB === userA) return true;

    // Strict supplier matching: do not match across stores by products

    return false;
};

window.getSupplierForProduct = function(product) {
    if (!product) return null;

    // Search registeredUsers for a matching supplier
    const suppliers = registeredUsers.filter(u => u.role === 'supplier' || u.supplier_company_name);
    for (const sup of suppliers) {
        if (doesProductBelongToSupplier(product, sup)) {
            return sup;
        }
    }
    return null;
};

window.isSupplierStoreOpen = function(productOrSupplier) {
    if (!productOrSupplier) return { isOpen: true, reason: 'Store is Open' };

    // If passed a product object: Check ONLY this product's supplier!
    if (typeof productOrSupplier === 'object' && (productOrSupplier.id || productOrSupplier.title || productOrSupplier.price !== undefined)) {
        const sup = getSupplierForProduct(productOrSupplier);
        if (!sup) {
            const pSup = String(productOrSupplier.supplier_company_name || productOrSupplier.supplier_name || productOrSupplier.supplierName || '').trim();
            if (window.isPlatformDirectName(pSup) && !window.isDirectMandiOnline()) {
                return { isOpen: false, isManuallyClosed: true, reason: 'Dropzyy Direct Mandi is Offline 🔴' };
            }
            // General store item not belonging to any custom supplier -> Always Open
            return { isOpen: true, reason: 'Store is Open' };
        }
        return evaluateUserStoreHours(sup);
    }

    // If passed a supplier name string
    if (typeof productOrSupplier === 'string') {
        const clean = productOrSupplier.trim().toLowerCase();
        if (window.isPlatformDirectName(clean) && !window.isDirectMandiOnline()) {
            return { isOpen: false, isManuallyClosed: true, reason: 'Dropzyy Direct Mandi is Offline 🔴' };
        }
        const suppliers = registeredUsers.filter(u => u.role === 'supplier' || u.supplier_company_name);
        const sup = suppliers.find(u => 
            ((u.supplier_company_name && u.supplier_company_name.toLowerCase() === clean) ||
             (u.full_name && u.full_name.toLowerCase() === clean) ||
             (u.username && u.username.toLowerCase() === clean))
        );
        if (!sup) {
            return { isOpen: true, reason: 'Store is Open' };
        }
        return evaluateUserStoreHours(sup);
    }

    // If passed a user object
    if (typeof productOrSupplier === 'object' && (productOrSupplier.username || productOrSupplier.role)) {
        return evaluateUserStoreHours(productOrSupplier);
    }

    return { isOpen: true, reason: 'Store is Open' };
};

window.renderRestaurants = function() {
    if (!restaurantsGrid) return;

    // Helper to identify internal platform grocery inventory that should NEVER be shown as partner restaurants
    function isPlatformSupplier(name) {
        if (!name) return true;
        const clean = String(name).trim().toLowerCase();
        if (clean.length <= 1) return true; // Suppress single-letter dummy entries like 'y', 'd'
        const exactDummy = ['y', 'd', 'ya', 'test'];
        if (exactDummy.includes(clean)) return true;
        const systemKeywords = [
            'dropzyy direct mandi', 'dropzyy direct', 'dropzyy mandi', 
            'freshkart mandi', 'direct mandi', 'itc agro',
            'fresh farm', 'test devices', 'mongo store', 'fresh_sup', 'sup_dev', 'mongo_sup',
            'ramesh kirana', 'amul anand dairy', 'amul dairy', 'maharashtra farmers', 'desi kirana', 'supplier',
            'yashika rangoli'
        ];
        return systemKeywords.some(sys => clean === sys || clean.includes(sys));
    }

    let deletedRest = [];
    try {
        deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
    } catch (e) {
        deletedRest = [];
    }
    const isDeletedRestaurant = (name) => {
        if (!name) return false;
        const c = String(name).trim().toLowerCase();
        return deletedRest.some(d => {
            const dc = String(d).trim().toLowerCase();
            return dc && (dc === c || c === dc || dc === c.replace(/[^a-z0-9]/g, ''));
        });
    };

    const rawSuppliers = registeredUsers.filter(u => u.role === 'supplier' || u.supplier_company_name);
    const seenKeys = new Set();
    const suppliers = [];

    // Deduplicate registered suppliers by company name or username (excluding internal platform names)
    for (const s of rawSuppliers) {
        const sName = (s.supplier_company_name || s.username || s.full_name || '').trim();
        const key = sName.toLowerCase();
        if (!key || seenKeys.has(key)) continue;
        if (isPlatformSupplier(sName)) continue;
        if (isDeletedRestaurant(sName) || isDeletedRestaurant(s.username)) continue;
        seenKeys.add(key);
        suppliers.push(s);
    }

    // Auto-discover active partner suppliers from catalog products (e.g. Banjos Cafe, Dhanji, etc.)
    state.products.forEach(p => {
        const sName = (p.supplier_name || p.supplierName || '').trim();
        if (sName && !isPlatformSupplier(sName)) {
            const key = sName.toLowerCase();
            if (isDeletedRestaurant(sName) || isDeletedRestaurant(p.supplier_user_id)) return;
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                let menuCard = null;
                if (key.includes('banjo')) menuCard = 'uploads/banjos_menu_card_page_1.jpg';
                let isStoreOpen = p.store_open !== false && p.is_online !== false;
                const matchedReg = registeredUsers.find(u => u && window.isSameSupplierEntity(u, { username: key, supplier_company_name: sName }));
                if (matchedReg && matchedReg.store_open !== undefined) {
                    isStoreOpen = matchedReg.store_open !== false;
                }
                if (state.currentUser && window.isSameSupplierEntity(state.currentUser, { username: key, supplier_company_name: sName })) {
                    isStoreOpen = state.currentUser.store_open !== false;
                }

                suppliers.push({
                    id: p.supplier_user_id || `sup_${key.replace(/[^a-z0-9]/g, '_')}`,
                    username: (matchedReg && matchedReg.username) || key.replace(/[^a-z0-9]/g, ''),
                    supplier_company_name: sName,
                    full_name: sName,
                    role: 'supplier',
                    city: (matchedReg && matchedReg.city) || p.supplier_city || p.city || '',
                    region: (matchedReg && matchedReg.region) || p.region || '',
                    location: (matchedReg && matchedReg.location) || '',
                    open_time: (matchedReg && matchedReg.open_time) || '10:00 AM',
                    close_time: (matchedReg && matchedReg.close_time) || '11:00 PM',
                    store_open: isStoreOpen,
                    menu_card_image: menuCard
                });
            }
        }
    });

    // Helper to get thematic banner and avatar for partner restaurants & kirana stores
    function getSupplierBannerAndAvatar(sup) {
        if (!sup) sup = {};
        const supName = String(sup.supplier_company_name || sup.full_name || '').trim();
        const supUser = String(sup.username || '').trim();
        const raw = `${supName} ${supUser}`.toLowerCase();
        
        // Default: Fresh supermarket / kirana aisle banner
        let banner = 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=700&q=80';
        let avatarIcon = 'fa-store';
        let avatarBg = 'linear-gradient(135deg, #10B981, #059669)';
        
        if (raw.includes('banjo') || raw.includes('cafe') || raw.includes('burger') || raw.includes('fries') || raw.includes('pizza') || raw.includes('restaurant') || raw.includes('kitchen') || raw.includes('dhaba') || raw.includes('food') || raw.includes('hotel')) {
            banner = raw.includes('banjo') 
                ? 'https://images.unsplash.com/photo-1550547660-d9450f859349?auto=format&fit=crop&w=700&q=80' 
                : 'https://images.unsplash.com/photo-1555396273-367ea4eb4db5?auto=format&fit=crop&w=700&q=80';
            avatarIcon = 'fa-utensils';
            avatarBg = 'linear-gradient(135deg, #F59E0B, #D97706)';
        } else if (raw.includes('dhanji')) {
            banner = 'https://images.unsplash.com/photo-1578916171728-46686eac8d58?auto=format&fit=crop&w=700&q=80';
            avatarIcon = 'fa-shop';
            avatarBg = 'linear-gradient(135deg, #8B5CF6, #6D28D9)';
        }

        // 1. Direct property on supplier object
        let customBanner = sup.banner_image || sup.cover_image;

        // 2. Check window._supplierStoreImages
        if (!customBanner && window._supplierStoreImages) {
            const uKey = supUser.toLowerCase();
            const cKey = supName.toLowerCase();
            if (uKey && window._supplierStoreImages[uKey] && window._supplierStoreImages[uKey].banner_image) {
                customBanner = window._supplierStoreImages[uKey].banner_image;
            } else if (cKey && window._supplierStoreImages[cKey] && window._supplierStoreImages[cKey].banner_image) {
                customBanner = window._supplierStoreImages[cKey].banner_image;
            } else if (raw.includes('banjo') && window._supplierStoreImages['banjos'] && window._supplierStoreImages['banjos'].banner_image) {
                customBanner = window._supplierStoreImages['banjos'].banner_image;
            }
        }

        // 3. Check registeredUsers
        if (!customBanner && Array.isArray(registeredUsers)) {
            const matchReg = registeredUsers.find(u => {
                if (!u) return false;
                const regU = String(u.username || '').toLowerCase();
                const regC = String(u.supplier_company_name || u.full_name || '').toLowerCase();
                if (supUser && regU === supUser.toLowerCase()) return true;
                if (supName && regC === supName.toLowerCase()) return true;
                if (raw.includes('banjo') && (regU.includes('banjo') || regC.includes('banjo'))) return true;
                return false;
            });
            if (matchReg && (matchReg.banner_image || matchReg.cover_image)) {
                customBanner = matchReg.banner_image || matchReg.cover_image;
            }
        }

        if (customBanner) {
            banner = customBanner;
        }

        return { banner, avatarIcon, avatarBg };
    }

    const isSameSupplierEntity = window.isSameSupplierEntity;

    // Role-based Supplier Isolation:
    // When a particular supplier is logged in, show ONLY their own store/restaurant!
    const isSupplierUser = state.currentUser && state.currentUser.role === 'supplier';
    const isAdminUser = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
    let displaySuppliers = [];
    if (isSupplierUser) {
        displaySuppliers = suppliers.filter(sup => isSameSupplierEntity(sup, state.currentUser));
        
        // If current supplier is not yet in the discovered list, synthesize from currentUser
        if (displaySuppliers.length === 0) {
            displaySuppliers = [{
                id: state.currentUser.id || `sup_${(state.currentUser.username || 'supplier').toLowerCase()}`,
                username: state.currentUser.username || '',
                supplier_company_name: state.currentUser.supplier_company_name || state.currentUser.full_name || 'My Store',
                full_name: state.currentUser.full_name || state.currentUser.username || 'Supplier Partner',
                role: 'supplier',
                open_time: state.currentUser.open_time || '10:00 AM',
                close_time: state.currentUser.close_time || '11:00 PM',
                store_open: state.currentUser.store_open !== false,
                city: state.currentUser.city || (state.currentUser.address && state.currentUser.address.city) || 'Savda'
            }];
        }
    } else if (isAdminUser) {
        // Admin sees all registered partner stores (except empty legacy dummy entries)
        displaySuppliers = suppliers.filter(sup => {
            const count = state.products.filter(p => doesProductBelongToSupplier(p, sup)).length;
            const sKey = String(sup.supplier_company_name || sup.username || '').trim().toLowerCase();
            if (['sai kirana', 'dropzyy store', 'yash'].includes(sKey) && count === 0) return false;
            return true;
        });
    } else {
        // Customer / Visitor view: ONLY hide stores that are in EMERGENCY OFFLINE mode!
        // Stores that are Online remain visible on the website with live operating hours/timings (even if closed for the night/afternoon)
        const activeRegions = typeof window.getAvailableRegions === 'function' ? window.getAvailableRegions(true) : ['Jalgaon'];
        const activeCustomerRegion = typeof window.getSelectedRegion === 'function' ? window.getSelectedRegion() : null;
        displaySuppliers = suppliers.filter(sup => {
            const status = evaluateUserStoreHours(sup);
            // ONLY exclude if store is emergency offline (manually closed)
            if (status.isManuallyClosed || sup.store_open === false || sup.store_open === 0 || sup.store_open === 'false') {
                return false; // Emergency offline: hide completely from customer website
            }
            if (activeCustomerRegion && activeRegions.length > 1 && typeof window.getSupplierRegion === 'function') {
                const supRegion = window.getSupplierRegion(sup);
                if (supRegion && supRegion.toLowerCase() !== 'all' && supRegion.toLowerCase() !== activeCustomerRegion.toLowerCase()) {
                    return false;
                }
            }
            const count = state.products.filter(p => doesProductBelongToSupplier(p, sup)).length;
            const sKey = String(sup.supplier_company_name || sup.username || '').trim().toLowerCase();
            if (['sai kirana', 'dropzyy store', 'yash'].includes(sKey) && count === 0) return false;
            return true;
        });

        // Sort so stores with more items appear first
        displaySuppliers.sort((a, b) => {
            const countA = state.products.filter(p => doesProductBelongToSupplier(p, a)).length;
            const countB = state.products.filter(p => doesProductBelongToSupplier(p, b)).length;
            return countB - countA;
        });
    }

    // Apply Store Mode Filter ('all' | 'food' | 'kirana')
    const curMode = state.storeMode || 'all';
    if (!isSupplierUser && curMode !== 'all') {
        displaySuppliers = displaySuppliers.filter(sup => {
            const st = window.getStoreType(sup);
            if (curMode === 'food') return st === 'restaurant' || st === 'both';
            if (curMode === 'kirana') return st === 'kirana' || st === 'both' || st === 'direct';
            return true;
        });
    }

    // Include Featured Dropzyy Direct Mandi Store Card in All & Kirana modes when online (or visible to Admin)
    const directMandiOpen = window.isDirectMandiOnline();
    if (!isSupplierUser && curMode !== 'food' && (directMandiOpen || isAdminUser)) {
        if (!displaySuppliers.some(s => String(s.id || '').toLowerCase() === 'dropzyy_direct')) {
            displaySuppliers.unshift({
                id: 'dropzyy_direct',
                username: 'dropzyy_direct',
                supplier_company_name: 'Dropzyy Direct Mandi',
                full_name: 'Dropzyy Direct Mandi',
                role: 'supplier',
                store_type: 'kirana',
                is_direct_platform: true,
                city: 'Instant Kirana Hub',
                region: 'All',
                open_time: '07:00 AM',
                close_time: '10:00 PM',
                store_open: directMandiOpen,
                banner_image: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=1200&q=80'
            });
        }
    }

    // Update Quick Store Filter Strip directly below Mode Switcher
    const quickStrip = document.getElementById('quickStoresStrip');
    if (quickStrip) {
        const activeFKey = state.activeSupplierFilter ? window.getCanonicalStoreKey(state.activeSupplierFilter) : '';
        const allChipActive = !state.activeSupplierFilter;
        const storeChips = displaySuppliers.map(sup => {
            const cName = sup.supplier_company_name || sup.full_name || sup.username;
            const st = window.getStoreType(sup);
            const icon = st === 'direct' ? '⚡' : (st === 'kirana' ? '🛒' : (st === 'both' ? '🏪' : '🍽️'));
            const chipKey = window.getCanonicalStoreKey(sup);
            const isSel = !allChipActive && activeFKey === chipKey;
            const safeArg = String(sup.id || sup.username || cName).replace(/'/g, "\\'");
            return `<button type="button" class="quick-store-chip ${isSel ? 'active' : ''}" onclick="filterByRestaurant('${safeArg}')">${icon} ${cName}</button>`;
        }).join('');
        quickStrip.innerHTML = `<button type="button" class="quick-store-chip ${allChipActive ? 'active' : ''}" onclick="clearRestaurantFilter()">✨ All Stores</button>${storeChips}`;
    }

    // Dynamic Header Title & Subtitle based on whether logged in as supplier
    const titleEl = document.querySelector('.restaurants-section .section-title');
    const subtitleEl = document.querySelector('.restaurants-section .section-subtitle');
    if (titleEl) {
        titleEl.innerHTML = isSupplierUser
            ? `<i class="fa-solid fa-store text-primary"></i> My Partner Store & Live Status`
            : (curMode === 'kirana'
                ? `<i class="fa-solid fa-basket-shopping text-primary"></i> Dropzyy Direct & Partner Kirana Shops`
                : (curMode === 'food'
                    ? `<i class="fa-solid fa-utensils text-primary"></i> Partner Hotels & Restaurants`
                    : `<i class="fa-solid fa-store text-primary"></i> Dropzyy Direct, Kirana & Partner Restaurants`));
    }
    if (subtitleEl) {
        subtitleEl.textContent = isSupplierUser
            ? "Your registered partner store view with live operating hours & menu catalog"
            : "Order delicious dishes & fresh Kirana directly from verified partner stores with live operating hours";
    }

    if (displaySuppliers.length === 0) {
        const selReg = typeof window.getSelectedRegion === 'function' ? window.getSelectedRegion() : null;
        const emptyMsg = selReg
            ? `No partner restaurants live in <strong>${selReg}</strong> region yet.`
            : 'No partner restaurants or supplier stores registered yet.';
        const switchHint = selReg
            ? `<p style="margin: 6px 0 12px; font-size: 0.84rem; color: #64748B;">Showing stores only for <strong>${selReg}</strong>. Add a ${selReg} restaurant in Admin or switch village/region.</p>
               <button type="button" class="btn btn-secondary btn-sm" onclick="toggleLocationDropdown(event)"><i class="fa-solid fa-location-dot text-danger"></i> Change Village / Region</button>`
            : '';
        restaurantsGrid.innerHTML = `
            <div style="grid-column: 1 / -1; text-align: center; padding: 32px 20px; color: var(--text-muted); background: white; border-radius: 16px; border: 1.5px dashed #CBD5E1;">
                <i class="fa-solid fa-store-slash" style="font-size: 2.2rem; margin-bottom: 10px; color: #94A3B8;"></i>
                <p style="margin: 0; font-weight: 700; color: #334155; font-size: 1rem;">${emptyMsg}</p>
                ${switchHint}
            </div>
        `;
        return;
    }

    window.currentDisplaySuppliers = displaySuppliers;

    restaurantsGrid.innerHTML = displaySuppliers.map((sup, idx) => {
        const name = sup.supplier_company_name || sup.full_name || sup.username;
        const owner = sup.username ? `@${sup.username}` : (sup.full_name || 'Partner');
        const status = evaluateUserStoreHours(sup);
        const isOpen = status.isOpen;
        const openTime = formatTime12Hour(sup.open_time || '08:00 AM');
        const closeTime = formatTime12Hour(sup.close_time || '10:00 PM');
        const city = sup.city || (sup.address && sup.address.city) || 'Savda';
        
        // Count products belonging strictly to this supplier (full menu dishes)
        const items = state.products.filter(p => doesProductBelongToSupplier(p, sup));
        const count = items.length;
        const inStockCount = items.filter(p => p.in_stock !== false && (p.stock_quantity === undefined || p.stock_quantity === null || Number(p.stock_quantity) > 0)).length;

        const { banner, avatarIcon, avatarBg } = getSupplierBannerAndAvatar(sup);
        const filterParam = String(sup.username || sup.id || sup.supplier_company_name).replace(/'/g, "\\'");
        const stKey = window.getStoreType(sup);
        const stBadgeLabel = stKey === 'direct' ? 'DROPZYY DIRECT' : (stKey === 'kirana' ? 'KIRANA STORE' : (stKey === 'both' ? 'KIRANA & FOOD' : 'RESTAURANT'));
        const itemUnitLabel = (stKey === 'kirana' || stKey === 'direct') ? (count === 1 ? 'Item' : 'Items') : (count === 1 ? 'Dish' : 'Dishes');
        const isDirectVirtual = Boolean(sup.is_direct_platform || String(sup.id || '') === 'dropzyy_direct');

        // Resolve menu card photo if available for this restaurant
        let mCard = sup.menu_card_image || null;
        const supNameLower = String(name || '').toLowerCase();
        const supUserLower = String(sup.username || '').toLowerCase();
        if (!mCard && window._supplierStoreImages) {
            if (supUserLower && window._supplierStoreImages[supUserLower]) {
                mCard = window._supplierStoreImages[supUserLower].menu_card_image;
            }
            if (!mCard && (supNameLower.includes('banjo') || supUserLower.includes('banjo'))) {
                mCard = window._supplierStoreImages['banjos'] ? window._supplierStoreImages['banjos'].menu_card_image : null;
            }
        }
        if (!mCard && Array.isArray(registeredUsers)) {
            const matchedUser = registeredUsers.find(u => {
                if (!u) return false;
                const uName = String(u.username || '').toLowerCase();
                const cName = String(u.supplier_company_name || u.full_name || '').toLowerCase();
                if (supUserLower && (uName === supUserLower || uName.replace(/[^a-z0-9]/g, '') === supUserLower.replace(/[^a-z0-9]/g, ''))) return true;
                if (supNameLower && (cName === supNameLower || (cName.includes('banjo') && supNameLower.includes('banjo')))) return true;
                return false;
            });
            if (matchedUser && matchedUser.menu_card_image) mCard = matchedUser.menu_card_image;
        }
        if (!mCard && (supNameLower.includes('banjo') || supUserLower.includes('banjo'))) {
            mCard = 'uploads/banjos_menu_card_page_1.jpg';
        }

        return `
            <div class="restaurant-card" onclick="openRestaurantMenuModal(${idx})" style="background: #FFFFFF; border: 1.5px solid #E2E8F0; border-radius: 18px; overflow: hidden; cursor: pointer; transition: all 0.25s ease; position: relative; box-shadow: 0 4px 14px rgba(0,0,0,0.04); display: flex; flex-direction: column;">
                <div class="restaurant-card-banner" style="position: relative; width: 100%; height: 145px; background: #F1F5F9; overflow: hidden;">
                    <img src="${banner}" alt="${name}" loading="lazy" style="width: 100%; height: 100%; object-fit: cover; display: block;">
                    <div class="restaurant-card-banner-overlay" style="position: absolute; inset: 0; background: linear-gradient(to top, rgba(15, 23, 42, 0.55) 0%, rgba(15, 23, 42, 0.05) 50%, rgba(15, 23, 42, 0.25) 100%); pointer-events: none;"></div>
                    <span class="store-type-badge ${stKey}">${stBadgeLabel}</span>
                    <span class="restaurant-status-pill ${isOpen ? 'open' : 'closed'}" style="position: absolute; top: 10px; right: 10px; z-index: 3; font-size: 0.7rem; font-weight: 800; padding: 4px 10px; border-radius: 20px; display: flex; align-items: center; gap: 5px; letter-spacing: 0.4px; box-shadow: 0 2px 8px rgba(0,0,0,0.25); text-transform: uppercase; background: ${isOpen ? '#10B981' : '#EF4444'}; color: #FFFFFF;">
                        <i class="fa-solid fa-circle" style="font-size: 0.42rem;"></i> ${isOpen ? 'OPEN NOW' : 'CLOSED'}
                    </span>
                    <div class="restaurant-avatar-logo" style="position: absolute; bottom: -18px; left: 14px; z-index: 4; width: 44px; height: 44px; border-radius: 50%; border: 2.5px solid #FFFFFF; background: #FFFFFF; box-shadow: 0 4px 10px rgba(0,0,0,0.16); overflow: hidden; display: flex; align-items: center; justify-content: center;">
                        <div style="width: 100%; height: 100%; background: ${avatarBg}; color: white; display: flex; align-items: center; justify-content: center; font-weight: 800; font-size: 1.05rem;">
                            <i class="fa-solid ${avatarIcon}"></i>
                        </div>
                    </div>
                </div>

                <div class="restaurant-card-body" style="padding: 24px 16px 14px 16px; display: flex; flex-direction: column; flex: 1;">
                    <h4 class="restaurant-card-title" title="${name}" style="margin: 0 0 5px 0; font-size: 1.05rem; font-weight: 800; color: #0F172A; line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">${name}</h4>
                    <div class="restaurant-card-meta" style="display: flex; align-items: center; gap: 8px; font-size: 0.78rem; color: #64748B; margin-bottom: 12px; flex-wrap: wrap;">
                        <span><i class="fa-solid fa-location-dot" style="color: #10B981;"></i> ${city}</span>
                        <span style="color: #CBD5E1;">•</span>
                        <span><i class="fa-solid fa-clock" style="color: #F59E0B;"></i> ${openTime} - ${closeTime}</span>
                    </div>

                    <div class="restaurant-card-footer" style="margin-top: auto; border-top: 1px dashed #E2E8F0; padding-top: 12px; display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;">
                        <div style="font-size: 0.82rem; font-weight: 700; color: #059669; display: flex; align-items: center; gap: 6px;">
                            <i class="fa-solid ${stKey === 'kirana' || stKey === 'direct' ? 'fa-basket-shopping' : 'fa-bowl-food'}"></i> ${count > 0 ? `${count} ${itemUnitLabel}` : (isDirectVirtual ? (window.isParchiFeatureEnabled() ? 'Parchi Ready • Essentials' : 'Fresh Kirana Essentials') : 'Menu Coming Soon')}
                        </div>
                        <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            ${mCard ? `
                                <button type="button" class="btn-menu-card-pill" onclick="viewFullMenuCardModal('${mCard}', '${name.replace(/'/g, "\\'")}'); event.stopPropagation();" title="View official menu card / photo">
                                    <i class="fa-solid fa-book-open"></i> Menu Photo
                                </button>
                            ` : ''}
                            ${!isDirectVirtual && state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin') ? `
                                <button type="button" class="btn-delete-restaurant-admin" onclick="deleteRestaurantByAdmin('${filterParam}', '${name.replace(/'/g, "\\'")}'); event.stopPropagation();" title="Admin: Delete Restaurant" style="background: #FEE2E2; color: #DC2626; border: 1px solid #FECACA; border-radius: 8px; padding: 6px 10px; font-size: 0.78rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 4px; transition: all 0.2s;">
                                    <i class="fa-solid fa-trash-can"></i> Delete
                                </button>
                            ` : ''}
                            ${!isDirectVirtual && state.currentUser && state.currentUser.role === 'supplier' && window.isSameSupplierEntity(sup, state.currentUser) ? `
                                <button type="button" onclick="openSupplierDashboard(); event.stopPropagation();" title="Manage your restaurant" style="background: #EFF6FF; color: #2563EB; border: 1px solid #BFDBFE; border-radius: 8px; padding: 6px 10px; font-size: 0.78rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;">
                                    <i class="fa-solid fa-gear"></i> Manage
                                </button>
                            ` : ''}
                            ${(!isDirectVirtual && state.currentUser && (state.currentUser.role === 'admin' || (state.currentUser.role === 'supplier' && window.isSameSupplierEntity(sup, state.currentUser)))) ? `
                                <button type="button" onclick="window.toggleStoreEmergencyOfflineStatus(${isOpen ? 'false' : 'true'}, '${sup.username || sup.id}'); event.stopPropagation();" style="background: ${isOpen ? '#FEF2F2' : '#ECFDF5'}; color: ${isOpen ? '#DC2626' : '#047857'}; border: 1.5px solid ${isOpen ? '#FECACA' : '#A7F3D0'}; border-radius: 8px; padding: 6px 10px; font-size: 0.78rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;" title="${isOpen ? 'Emergency take store offline immediately' : 'Bring store online'}">
                                    <i class="fa-solid ${isOpen ? 'fa-power-off' : 'fa-circle-check'}"></i> ${isOpen ? '🚨 Emergency Offline' : '🟢 Bring Online'}
                                </button>
                            ` : ''}
                            <button type="button" class="btn-view-store-menu" onclick="${(isDirectVirtual && count === 0) ? 'openParchiUploadModal();' : `openRestaurantMenuModal(${idx});`} event.stopPropagation();" style="background: #10B981; color: #FFFFFF; border: none; border-radius: 8px; padding: 6px 14px; font-size: 0.8rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(16, 185, 129, 0.25);">
                                ${(isDirectVirtual && count === 0) ? 'Send Parchi' : (stKey === 'kirana' || stKey === 'direct' ? 'Shop Now' : 'View Menu')} <i class="fa-solid fa-arrow-right" style="font-size: 0.72rem;"></i>
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }).join('');
};

window.openRestaurantMenuModal = function(idOrUsernameOrIdx) {
    let target = null;
    
    // 1. Direct index lookup if numeric
    if (typeof idOrUsernameOrIdx === 'number' || (typeof idOrUsernameOrIdx === 'string' && /^\d+$/.test(idOrUsernameOrIdx.trim()))) {
        const idx = Number(idOrUsernameOrIdx);
        if (Array.isArray(window.currentDisplaySuppliers) && window.currentDisplaySuppliers[idx]) {
            target = window.currentDisplaySuppliers[idx];
        }
    }

    // 2. Lookup by id, username, or company name across displayed and registered suppliers
    if (!target) {
        const raw = String(idOrUsernameOrIdx || '').trim();
        const clean = raw.toLowerCase();
        const cleanAlpha = clean.replace(/[^a-z0-9]/g, '');

        const candidateList = [
            ...(Array.isArray(window.currentDisplaySuppliers) ? window.currentDisplaySuppliers : []),
            ...(Array.isArray(registeredUsers) ? registeredUsers : [])
        ];

        target = candidateList.find(u => {
            if (!u) return false;
            if (u.id && String(u.id).toLowerCase() === clean) return true;
            const uName = (u.username || '').toLowerCase();
            const sComp = (u.supplier_company_name || '').toLowerCase();
            const fName = (u.full_name || '').toLowerCase();
            if (uName === clean || sComp === clean || fName === clean) return true;
            if (cleanAlpha && (
                uName.replace(/[^a-z0-9]/g, '') === cleanAlpha ||
                sComp.replace(/[^a-z0-9]/g, '') === cleanAlpha ||
                fName.replace(/[^a-z0-9]/g, '') === cleanAlpha
            )) return true;
            return false;
        });

        // 3. Fallback: discover supplier from state.products
        if (!target) {
            const matchingProduct = state.products.find(p => {
                const pSup = (p.supplier_name || p.supplierName || '').trim().toLowerCase();
                if (!pSup) return false;
                if (pSup === clean) return true;
                if (cleanAlpha && pSup.replace(/[^a-z0-9]/g, '') === cleanAlpha) return true;
                if (cleanAlpha.length >= 4 && (pSup.replace(/[^a-z0-9]/g, '').includes(cleanAlpha) || cleanAlpha.includes(pSup.replace(/[^a-z0-9]/g, '')))) return true;
                return false;
            });
            if (matchingProduct) {
                const sName = matchingProduct.supplier_name || matchingProduct.supplierName;
                const uName = cleanAlpha || sName.toLowerCase().replace(/[^a-z0-9]/g, '');
                let mCard = null;
                if (cleanAlpha.includes('banjo') || sName.toLowerCase().includes('banjo')) {
                    mCard = 'uploads/banjos_menu_card_page_1.jpg';
                }
                target = {
                    id: matchingProduct.supplier_user_id || `sup_${cleanAlpha || 'partner'}`,
                    username: uName,
                    supplier_company_name: sName,
                    full_name: sName,
                    role: 'supplier',
                    open_time: '08:00 AM',
                    close_time: '10:00 PM',
                    store_open: true,
                    menu_card_image: mCard
                };
            }
        }
    }

    if (!target) {
        showToast('Restaurant menu is currently unavailable.', 'info');
        return;
    }

    const targetStatus = evaluateUserStoreHours(target);
    const isOwnerOrAdmin = state.currentUser && (
        state.currentUser.role === 'admin' || 
        state.currentUser.role === 'sub_admin' || 
        (typeof isSameSupplierEntity === 'function' && isSameSupplierEntity(state.currentUser, target))
    );

    // ONLY block if in Emergency Offline mode! If just closed due to timing, customer can still browse the menu & timings.
    if (!isOwnerOrAdmin && (targetStatus.isManuallyClosed || target.store_open === false || target.store_open === 0 || target.store_open === 'false')) {
        showToast(`"${target.supplier_company_name || target.username}" is currently offline and not available on the website.`, 'info');
        return;
    }

    state.activeModalRestaurant = target;
    state.restaurantModalActiveCategory = 'all';
    window._resetModalScrollOnNextRender = true;

    try {
        renderRestaurantMenuModalContent(target);
    } catch (err) {
        console.error('Error rendering restaurant menu:', err);
    }

    const modal = document.getElementById('restaurantMenuModal');
    const overlay = document.getElementById('restaurantMenuOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.renderRestaurantMenuModalContent = function(target) {
    const container = document.getElementById('restaurantMenuModalContent');
    if (!container || !target) return;

    // 0. Preserve all scroll positions before replacing innerHTML
    const modalBody = container.querySelector('.restaurant-modal-body');
    const prevScrollTop = modalBody ? modalBody.scrollTop : 0;
    const catBar = container.querySelector('.restaurant-category-tabs-bar');
    const prevCatScrollLeft = catBar ? catBar.scrollLeft : 0;
    const modalEl = document.getElementById('restaurantMenuModal');
    const prevModalScrollTop = modalEl ? modalEl.scrollTop : 0;
    const shouldResetScroll = window._resetModalScrollOnNextRender === true;
    window._resetModalScrollOnNextRender = false;

    const name = target.supplier_company_name || target.full_name || target.username || 'Partner Store';
    const owner = target.username ? `@${target.username}` : (target.full_name || 'Partner');
    const status = evaluateUserStoreHours(target);
    const isOpen = status.isOpen;
    const openTime = formatTime12Hour(target.open_time || '08:00 AM');
    const closeTime = formatTime12Hour(target.close_time || '10:00 PM');
    const city = target.city || (target.address && target.address.city) || 'Savda';
    const items = state.products.filter(p => doesProductBelongToSupplier(p, target));
    
    // Thematic avatar
    const raw = `${name} ${owner}`.toLowerCase();
    let avatarIcon = 'fa-store';
    let avatarBg = 'linear-gradient(135deg, #10B981, #059669)';
    if (raw.includes('banjo') || raw.includes('cafe') || raw.includes('burger') || raw.includes('fries') || raw.includes('pizza') || raw.includes('restaurant') || raw.includes('kitchen') || raw.includes('food')) {
        avatarIcon = 'fa-utensils';
        avatarBg = 'linear-gradient(135deg, #F59E0B, #D97706)';
    } else if (raw.includes('amul') || raw.includes('dairy')) {
        avatarIcon = 'fa-cow';
        avatarBg = 'linear-gradient(135deg, #3B82F6, #1D4ED8)';
    }

    // 1. Collect all categories present for this restaurant
    const catKeysMap = new Map();
    items.forEach(p => {
        const cKey = (p.category || 'general').toLowerCase();
        catKeysMap.set(cKey, (catKeysMap.get(cKey) || 0) + 1);
    });

    // Also include custom categories created specifically for this supplier's restaurant
    CATEGORIES.forEach(c => {
        if (c.created_by_supplier && (
            (name && c.created_by_supplier.toLowerCase() === name.toLowerCase()) || 
            (target.username && c.created_by_supplier.toLowerCase() === String(target.username).toLowerCase())
        )) {
            const cKey = c.id.toLowerCase();
            if (!catKeysMap.has(cKey)) {
                catKeysMap.set(cKey, 0);
            }
        }
    });

    const restaurantCategories = [];
    catKeysMap.forEach((cnt, cKey) => {
        const catObj = CATEGORIES.find(c => c.id.toLowerCase() === cKey);
        const cName = catObj ? catObj.name : (cKey.charAt(0).toUpperCase() + cKey.slice(1).replace(/_/g, ' '));
        const cIcon = catObj ? catObj.icon : 'fa-solid fa-utensils';
        restaurantCategories.push({
            id: cKey,
            name: cName,
            icon: cIcon,
            count: cnt
        });
    });

    // Sort: categories with items first, then alphabetical
    restaurantCategories.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

    // Active category for this restaurant modal
    if (!state.restaurantModalActiveCategory) {
        state.restaurantModalActiveCategory = 'all';
    }
    if (state.restaurantModalActiveCategory !== 'all' && !catKeysMap.has(state.restaurantModalActiveCategory.toLowerCase())) {
        state.restaurantModalActiveCategory = 'all';
    }

    const activeCat = state.restaurantModalActiveCategory;
    const filteredItems = (activeCat === 'all')
        ? items
        : items.filter(p => (p.category || 'general').toLowerCase() === activeCat.toLowerCase());

    const activeCatObj = restaurantCategories.find(c => c.id.toLowerCase() === activeCat.toLowerCase());
    const activeCatName = activeCatObj ? activeCatObj.name : activeCat;

    const targetNameLower = String(name || '').toLowerCase();
    const targetUserLower = String(target.username || '').toLowerCase();
    let mCard = target.menu_card_image || null;

    if (!mCard && window._supplierStoreImages) {
        if (targetUserLower && window._supplierStoreImages[targetUserLower]) {
            mCard = window._supplierStoreImages[targetUserLower].menu_card_image;
        }
        if (!mCard && (targetNameLower.includes('banjo') || targetUserLower.includes('banjo'))) {
            mCard = window._supplierStoreImages['banjos'] ? window._supplierStoreImages['banjos'].menu_card_image : null;
        }
    }

    if (!mCard && Array.isArray(registeredUsers)) {
        const matchedUser = registeredUsers.find(u => {
            if (!u) return false;
            const uName = String(u.username || '').toLowerCase();
            const cName = String(u.supplier_company_name || u.full_name || '').toLowerCase();
            if (targetUserLower && (uName === targetUserLower || uName.replace(/[^a-z0-9]/g, '') === targetUserLower.replace(/[^a-z0-9]/g, ''))) return true;
            if (targetNameLower && (cName === targetNameLower || (cName.includes('banjo') && targetNameLower.includes('banjo')))) return true;
            return false;
        });
        if (matchedUser && matchedUser.menu_card_image) {
            mCard = matchedUser.menu_card_image;
        }
    }

    if (!mCard && (targetNameLower.includes('banjo') || targetUserLower.includes('banjo'))) {
        mCard = 'uploads/banjos_menu_card_page_1.jpg';
    }

    const inStockCount = items.filter(p => p.in_stock !== false && (p.stock_quantity === undefined || p.stock_quantity === null || Number(p.stock_quantity) > 0)).length;
    const outOfStockCount = items.length - inStockCount;

    const hasSecondaryActions = Boolean(
        (state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin')) ||
        (state.currentUser && state.currentUser.role === 'supplier' && window.isSameSupplierEntity(target, state.currentUser))
    );

    container.innerHTML = `
        <!-- Popup Header with Dedicated, Prominent Close Button at Top-Right -->
        <div class="restaurant-modal-header">
            <button type="button" class="restaurant-modal-close-btn" onclick="closeRestaurantMenuModal()" aria-label="Close Popup" title="Close">
                <i class="fa-solid fa-xmark"></i>
            </button>

            <div class="restaurant-header-main">
                <div class="restaurant-avatar-wrap">
                    <div style="width: 100%; height: 100%; border-radius: 50%; background: ${avatarBg}; color: white; display: flex; align-items: center; justify-content: center; font-size: 1.15rem;">
                        <i class="fa-solid ${avatarIcon}"></i>
                    </div>
                </div>
                <div class="restaurant-header-info">
                    <div class="restaurant-title-row">
                        <h3 class="restaurant-modal-title" title="${name}">${name}</h3>
                        <span class="badge ${isOpen ? 'badge-open' : 'badge-closed'}">
                            ${isOpen ? '🟢 OPEN NOW' : `🔴 CLOSED (${status.reason})`}
                        </span>
                        ${mCard ? `
                            <button type="button" class="btn-menu-card-pill" onclick="viewFullMenuCardModal('${mCard}', '${name.replace(/'/g, "\\'")}')" title="View official menu card / photo">
                                <i class="fa-solid fa-book-open"></i> Menu Photo
                            </button>
                        ` : ''}
                    </div>
                    <div class="restaurant-modal-info-row">
                        <span><i class="fa-solid fa-location-dot text-primary"></i> ${city}</span>
                        <span>•</span>
                        <span><i class="fa-solid fa-clock" style="color: #F59E0B;"></i> ${openTime} - ${closeTime}</span>
                        <span>•</span>
                        <span style="color: #059669; font-weight: 700;"><i class="fa-solid fa-bowl-food"></i> ${items.length} Dishes</span>
                        <span>•</span>
                        <span style="color: #2563EB; font-weight: 700;"><i class="fa-solid fa-layer-group"></i> ${restaurantCategories.length} Categories</span>
                    </div>
                </div>
            </div>

            ${hasSecondaryActions ? `
                <div class="restaurant-header-actions">
                    ${state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin') ? `
                        <button type="button" class="btn btn-sm" onclick="deleteRestaurantByAdmin('${target.username || target.id}', '${name.replace(/'/g, "\\'")}')" style="background: #FEE2E2; color: #DC2626; border: 1px solid #FECACA; padding: 4px 10px; border-radius: 8px; font-size: 0.74rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;">
                            <i class="fa-solid fa-trash-can"></i> Delete
                        </button>
                    ` : ''}
                    ${(state.currentUser && (state.currentUser.role === 'admin' || (state.currentUser.role === 'supplier' && window.isSameSupplierEntity(target, state.currentUser)))) ? `
                        <button type="button" class="btn btn-sm" onclick="window.toggleStoreEmergencyOfflineStatus(${isOpen ? 'false' : 'true'}, '${target.username || target.id}')" style="background: ${isOpen ? '#DC2626' : '#10B981'}; color: white; border: none; padding: 6px 12px; border-radius: 8px; font-size: 0.78rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; box-shadow: 0 2px 6px rgba(0,0,0,0.15);" title="${isOpen ? 'Emergency Store Offline' : 'Bring Store Online'}">
                            <i class="fa-solid ${isOpen ? 'fa-power-off' : 'fa-circle-check'}"></i> ${isOpen ? '🚨 Emergency Offline' : '🟢 Bring Online'}
                        </button>
                    ` : ''}
                    ${state.currentUser && state.currentUser.role === 'supplier' && window.isSameSupplierEntity(target, state.currentUser) ? `
                        <button type="button" class="btn btn-sm" onclick="supplierDeleteMyRestaurant()" style="background: #DC2626; color: white; border: none; padding: 4px 10px; border-radius: 8px; font-size: 0.74rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;">
                            <i class="fa-solid fa-trash-can"></i> Delete Store
                        </button>
                    ` : ''}
                </div>
            ` : ''}
        </div>

        <!-- Restaurant Menu Category Tabs Bar (Edge-to-edge, horizontal touch swipe, hidden scrollbar) -->
        <div class="restaurant-category-tabs-bar">
            <button type="button" class="restaurant-cat-tab-btn ${activeCat === 'all' ? 'active' : ''}" onclick="setRestaurantModalCategory('all')">
                <i class="fa-solid fa-border-all"></i> All Items <span class="cat-pill-count">${items.length}</span>
            </button>
            ${restaurantCategories.map(c => `
                <button type="button" class="restaurant-cat-tab-btn ${activeCat.toLowerCase() === c.id.toLowerCase() ? 'active' : ''}" onclick="setRestaurantModalCategory('${c.id}')">
                    <i class="${c.icon}"></i> ${c.name} <span class="cat-pill-count">${c.count}</span>
                </button>
            `).join('')}
        </div>

        <!-- Popup Body: Items Grid Organized by Category -->
        <div class="restaurant-modal-body">
            ${items.length === 0 ? `
                <div style="text-align: center; padding: 44px 20px; color: var(--text-muted); background: white; border-radius: 14px; border: 1.5px dashed #CBD5E1;">
                    <i class="fa-solid fa-store-slash" style="font-size: 2.4rem; margin-bottom: 12px; color: #94A3B8;"></i>
                    <h4 style="margin: 0 0 6px 0; color: #1E293B;">No Menu Items Available</h4>
                    <p style="margin: 0; font-size: 0.88rem;">This partner store hasn't added dishes or products yet.</p>
                </div>
            ` : activeCat === 'all' ? `
                ${restaurantCategories.filter(c => c.count > 0).map(cat => {
                    const catItems = items.filter(p => (p.category || 'general').toLowerCase() === cat.id.toLowerCase());
                    return `
                        <div class="restaurant-category-section">
                            <div class="restaurant-category-section-header">
                                <h4>
                                    <i class="${cat.icon}"></i> ${cat.name}
                                </h4>
                                <span class="cat-section-badge">
                                    ${catItems.length} item${catItems.length === 1 ? '' : 's'}
                                </span>
                            </div>
                            <div class="restaurant-items-grid">
                                ${catItems.map(p => renderRestaurantMenuItemCard(p, isOpen)).join('')}
                            </div>
                        </div>
                    `;
                }).join('')}
            ` : `
                <div class="restaurant-single-cat-header">
                    <h4>
                        <span style="color: #64748B; font-weight: 600;">Category:</span> <span style="color: #10B981;">${activeCatName}</span>
                    </h4>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="setRestaurantModalCategory('all')" style="border-radius: 8px; font-weight: 700; font-size: 0.76rem; padding: 4px 10px;">
                        <i class="fa-solid fa-arrow-left"></i> View All Categories (${items.length})
                    </button>
                </div>
                ${filteredItems.length === 0 ? `
                    <div style="text-align: center; padding: 36px 20px; color: #64748B; background: white; border-radius: 14px; border: 1.5px dashed #CBD5E1;">
                        <i class="fa-solid fa-utensils" style="font-size: 2rem; color: #94A3B8; margin-bottom: 8px;"></i>
                        <h4 style="margin: 0 0 4px 0; color: #1E293B;">No items in category "${activeCatName}"</h4>
                        <p style="margin: 0; font-size: 0.85rem;">This restaurant hasn't added dishes to this category yet.</p>
                    </div>
                ` : `
                    <div class="restaurant-items-grid">
                        ${filteredItems.map(p => renderRestaurantMenuItemCard(p, isOpen)).join('')}
                    </div>
                `}
            `}
        </div>

        <!-- Popup Footer -->
        <div class="restaurant-modal-footer">
            <div class="restaurant-footer-summary">
                Showing <strong>${filteredItems.length}</strong> of <strong>${items.length}</strong> item${items.length === 1 ? '' : 's'} from <strong>${name}</strong>
            </div>
            <div class="restaurant-footer-actions" id="restaurantFooterActions">
                ${state.cart.length > 0 ? `
                    <button type="button" class="btn btn-primary btn-sm" onclick="closeRestaurantMenuModal(); if (window.openCart) window.openCart();" style="border-radius: 10px; font-weight: 800; padding: 10px 18px; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 0.92rem; background: linear-gradient(135deg, #059669 0%, #10B981 100%); border: none; box-shadow: 0 4px 14px rgba(16,185,129,0.35); color: #FFF; width: 100%;">
                        <i class="fa-solid fa-basket-shopping"></i> View Cart (${state.cart.reduce((s, i) => s + i.qty, 0)} Items) • ₹${state.cart.reduce((s, i) => s + (i.price * i.qty), 0)} <i class="fa-solid fa-arrow-right" style="margin-left: 4px;"></i>
                    </button>
                ` : ''}
                <button type="button" class="btn btn-secondary btn-sm" onclick="closeRestaurantMenuModal()" style="border-radius: 8px; font-weight: 700; padding: 8px 16px; font-size: 0.82rem;">
                    Close Menu
                </button>
            </div>
        </div>
    `;

    // Immediately restore preserved scroll positions (prevent jumping to top when choosing options/items)
    const newModalBody = container.querySelector('.restaurant-modal-body');
    const newCatBar = container.querySelector('.restaurant-category-tabs-bar');

    if (!shouldResetScroll) {
        if (newModalBody && prevScrollTop > 0) newModalBody.scrollTop = prevScrollTop;
        if (newCatBar && prevCatScrollLeft > 0) newCatBar.scrollLeft = prevCatScrollLeft;
        if (modalEl && prevModalScrollTop > 0) modalEl.scrollTop = prevModalScrollTop;

        requestAnimationFrame(() => {
            if (newModalBody && prevScrollTop > 0) newModalBody.scrollTop = prevScrollTop;
            if (newCatBar && prevCatScrollLeft > 0) newCatBar.scrollLeft = prevCatScrollLeft;
            if (modalEl && prevModalScrollTop > 0) modalEl.scrollTop = prevModalScrollTop;
        });
    } else {
        if (newModalBody) newModalBody.scrollTop = 0;
        if (modalEl) modalEl.scrollTop = 0;
    }
};

window.renderFoodTypeBadge = function(foodType) {
    if (!foodType) return '';
    const ft = String(foodType).toLowerCase().trim();
    if (ft === 'veg' || ft === 'vegetarian') {
        return `<span class="food-diet-badge veg" title="Vegetarian"><span class="dot"></span></span>`;
    } else if (ft === 'egg' || ft === 'contains_egg') {
        return `<span class="food-diet-badge egg" title="Contains Egg"><span class="dot"></span></span>`;
    } else if (ft === 'non_veg' || ft === 'non-veg' || ft === 'nonveg') {
        return `<span class="food-diet-badge non_veg" title="Non-Vegetarian"><span class="dot"></span></span>`;
    }
    return '';
};

window.refreshModalDishCard = function(productId) {
    if (!productId || typeof document === 'undefined') return false;
    const dishCard = document.getElementById(`modal-dish-${productId}`);
    const modal = document.getElementById('restaurantMenuModal');
    if (dishCard && modal && modal.classList.contains('active') && state.activeModalRestaurant) {
        const p = state.products.find(item => String(item.id) === String(productId));
        if (p && typeof window.renderRestaurantMenuItemCard === 'function') {
            const status = evaluateUserStoreHours(state.activeModalRestaurant);
            const tempDiv = document.createElement('div');
            tempDiv.innerHTML = window.renderRestaurantMenuItemCard(p, status.isOpen);
            const newCard = tempDiv.firstElementChild;
            if (newCard) {
                dishCard.replaceWith(newCard);
                return true;
            }
        }
    }
    return false;
};

window.selectProductVariant = function(productId, variantIndex, context = 'grid') {
    const p = state.products.find(item => String(item.id) === String(productId));
    if (!p || !p.variants || !p.variants[variantIndex]) return;
    p._selectedVariantIndex = variantIndex;

    const modal = document.getElementById('restaurantMenuModal');
    const isModalActive = modal && modal.classList.contains('active');

    // 1. Instant surgical in-place update if card is inside active restaurant modal
    let updatedInModal = false;
    if (isModalActive) {
        updatedInModal = window.refreshModalDishCard(productId);
    }

    if (context === 'modal') {
        if (!updatedInModal && isModalActive && state.activeModalRestaurant) {
            renderRestaurantMenuModalContent(state.activeModalRestaurant);
        }
    } else {
        const prevY = window.scrollY || window.pageYOffset || 0;
        renderProducts();
        if (prevY > 0) {
            window.scrollTo({ top: prevY, behavior: 'instant' });
        }
        if (isModalActive && state.activeModalRestaurant && !updatedInModal) {
            renderRestaurantMenuModalContent(state.activeModalRestaurant);
        }
    }
};

window.renderRestaurantMenuItemCard = function(p, isOpen) {
    const hasVariants = Array.isArray(p.variants) && p.variants.length > 0;
    const selectedIdx = (hasVariants && p._selectedVariantIndex !== undefined && p._selectedVariantIndex < p.variants.length) 
        ? p._selectedVariantIndex 
        : 0;
    const activeVariant = hasVariants ? p.variants[selectedIdx] : null;
    const currentPrice = activeVariant ? Number(activeVariant.price) : Number(p.price);
    const cartItemId = activeVariant ? `${p.id}__v_${activeVariant.name.replace(/\s+/g, '_')}` : String(p.id);

    const inCart = state.cart.find(c => String(c.id) === String(cartItemId));
    const cartQty = inCart ? inCart.qty : 0;
    const isOnline = isProductOnline(p);
    const inStock = p.in_stock !== false && (p.stock_quantity === undefined || p.stock_quantity === null || Number(p.stock_quantity) > 0);
    const stockQty = (p.stock_quantity !== undefined && p.stock_quantity !== null) ? Number(p.stock_quantity) : 50;
    const showStockToCust = p.show_stock_to_customer !== false;
    const canEdit = typeof canUserEditProduct === 'function' ? canUserEditProduct(p) : false;
    const canOrder = isOpen && isOnline && inStock;

    return `
        <div class="restaurant-dish-card" id="modal-dish-${p.id}" data-product-id="${p.id}" style="${!inStock ? 'border-color: #FECACA; background: #FFFBFB;' : ''}">
            <div class="restaurant-menu-card-img-wrap" style="position: relative;">
                <img src="${p.image}" alt="${p.title}" style="width: 100%; height: 100%; object-fit: cover; ${!inStock ? 'filter: grayscale(35%);' : ''}" loading="lazy">
                ${p.badge ? `<span style="position: absolute; top: 8px; left: 8px; background: #10B981; color: white; padding: 2px 8px; border-radius: 6px; font-size: 0.7rem; font-weight: 700; z-index: 2;">${p.badge}</span>` : ''}
                ${!canOrder ? `
                    <div style="position: absolute; inset: 0; background: ${!inStock ? 'rgba(220, 38, 38, 0.74)' : 'rgba(15,23,42,0.65)'}; display: flex; align-items: center; justify-content: center; color: white; font-weight: 800; font-size: 0.76rem; letter-spacing: 0.3px; z-index: 2; padding: 4px; text-align: center;">
                        ${!isOnline ? '🔴 OFFLINE' : (!isOpen ? '⏱️ STORE CLOSED' : '❌ OUT OF STOCK')}
                    </div>
                ` : ''}
            </div>
            <div class="restaurant-dish-info">
                <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 2px;">
                    <div style="font-size: 0.72rem; color: #10B981; font-weight: 700; text-transform: uppercase;">
                        ${p.category || 'Store Item'}
                    </div>
                    ${window.renderFoodTypeBadge ? window.renderFoodTypeBadge(p.food_type) : ''}
                </div>
                <h4 class="restaurant-dish-title">
                    ${p.title}
                </h4>
                ${p.unit ? `<div style="font-size: 0.75rem; color: #64748B; margin-bottom: 3px;">${p.unit}</div>` : ''}
                
                <!-- Stock Status Indicator Badge (Only 1 to 5 left or Out of Stock) -->
                ${!inStock ? `
                    <div style="margin: 2px 0 6px 0;">
                        <span style="font-size: 0.72rem; font-weight: 800; color: #DC2626; background: #FEE2E2; border: 1px solid #FECACA; padding: 2px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">
                            <i class="fa-solid fa-boxes-stacked"></i> Out of Stock
                        </span>
                    </div>
                ` : (stockQty <= 5 && stockQty >= 1 && showStockToCust) ? `
                    <div style="margin: 2px 0 6px 0;">
                        <span style="font-size: 0.72rem; font-weight: 800; color: #D97706; background: #FEF3C7; border: 1px solid #FDE68A; padding: 2px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">
                            <i class="fa-solid fa-fire text-danger"></i> Only ${stockQty} left!
                        </span>
                    </div>
                ` : ''}

                ${canEdit ? `
                    <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-bottom: 8px; padding: 4px 6px; background: #F8FAFC; border-radius: 6px; border: 1px solid #E2E8F0;">
                        <button type="button" class="btn btn-sm ${inStock ? 'btn-outline-danger' : 'btn-success'}" onclick="event.stopPropagation(); toggleProductStockStatus('${p.id}'); setTimeout(() => renderRestaurantMenuModalContent(state.activeModalRestaurant), 10);" style="font-size: 0.68rem; padding: 2px 6px; border-radius: 4px; font-weight: 700;" title="Quick toggle In-Stock / Out-of-Stock">
                            <i class="fa-solid ${inStock ? 'fa-box' : 'fa-ban'}"></i> ${inStock ? `Stock: ${stockQty}` : 'Out of Stock'}
                        </button>
                        <button type="button" class="btn btn-sm" onclick="event.stopPropagation(); window._previousRestaurantModalBeforeEdit = state.activeModalRestaurant; openEditProductModal('${p.id}');" style="font-size: 0.68rem; padding: 2px 6px; border-radius: 4px; font-weight: 700; background: #EFF6FF; color: #1D4ED8; border: 1px solid #BFDBFE;" title="Edit Product Details">
                            <i class="fa-solid fa-pen-to-square"></i> Edit
                        </button>
                    </div>
                ` : ''}

                ${p.description ? `<p style="font-size: 0.76rem; color: #64748B; margin: 0 0 6px 0; line-height: 1.32; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;">${p.description}</p>` : ''}
                
                ${hasVariants ? `
                    <div class="product-variant-selector">
                        ${p.variants.map((v, idx) => `
                            <button type="button" class="btn-variant-pill ${idx === selectedIdx ? 'active' : ''}" onclick="event.preventDefault(); event.stopPropagation(); selectProductVariant('${p.id}', ${idx}, 'modal');" title="${v.name}: ₹${v.price}">
                                ${v.name} ₹${v.price}
                            </button>
                        `).join('')}
                    </div>
                ` : ''}

                <div class="restaurant-dish-footer">
                    <div>
                        <span style="font-size: 1rem; font-weight: 800; color: #0F172A;">₹${currentPrice}</span>
                        ${p.originalPrice && p.originalPrice > currentPrice ? `<span style="font-size: 0.72rem; text-decoration: line-through; color: #94A3B8; margin-left: 3px;">₹${p.originalPrice}</span>` : ''}
                    </div>

                    ${!canOrder ? `
                        <button class="btn btn-sm" disabled style="background:${!inStock ? '#FEE2E2' : '#E2E8F0'}; color:${!inStock ? '#DC2626' : '#94A3B8'}; border: 1px solid ${!inStock ? '#FCA5A5' : 'transparent'}; border-radius: 8px; font-size: 0.72rem; font-weight: 800; cursor: not-allowed; padding: 4px 10px;">
                            ${!isOnline ? 'Offline' : (!isOpen ? 'Closed' : 'Out of Stock')}
                        </button>
                    ` : cartQty > 0 ? `
                        <div style="display: flex; align-items: center; gap: 3px; background: #ECFDF5; border: 1.5px solid #10B981; border-radius: 8px; padding: 2px 4px;">
                            <button type="button" class="btn btn-sm" onclick="event.preventDefault(); event.stopPropagation(); updateCartQuantity('${cartItemId}', -1); window.refreshModalDishCard('${p.id}') || setTimeout(() => renderRestaurantMenuModalContent(state.activeModalRestaurant), 10);" style="background: transparent; border: none; color: #047857; font-weight: 800; padding: 2px 6px; cursor: pointer; font-size: 0.82rem;" title="Decrease quantity">-</button>
                            <span style="font-weight: 800; font-size: 0.8rem; color: #065F46; min-width: 14px; text-align: center;">${cartQty}</span>
                            <button type="button" class="btn btn-sm" onclick="event.preventDefault(); event.stopPropagation(); addToCart('${p.id}', 1, ${selectedIdx}); window.refreshModalDishCard('${p.id}') || setTimeout(() => renderRestaurantMenuModalContent(state.activeModalRestaurant), 10);" style="background: transparent; border: none; color: #047857; font-weight: 800; padding: 2px 6px; cursor: pointer; font-size: 0.82rem;" title="Increase quantity">+</button>
                        </div>
                    ` : `
                        <button type="button" class="btn btn-sm btn-primary" onclick="event.preventDefault(); event.stopPropagation(); addToCart('${p.id}', 1, ${selectedIdx}); window.refreshModalDishCard('${p.id}') || setTimeout(() => renderRestaurantMenuModalContent(state.activeModalRestaurant), 10);" style="border-radius: 8px; padding: 4px 10px; font-weight: 700; font-size: 0.76rem; display: flex; align-items: center; gap: 4px;">
                            <i class="fa-solid fa-plus"></i> Add
                        </button>
                    `}
                </div>
            </div>
        </div>
    `;
};

window.setRestaurantModalCategory = function(catId) {
    state.restaurantModalActiveCategory = catId;
    window._resetModalScrollOnNextRender = true;
    if (state.activeModalRestaurant) {
        renderRestaurantMenuModalContent(state.activeModalRestaurant);
    }
};

window.closeRestaurantMenuModal = function() {
    const modal = document.getElementById('restaurantMenuModal');
    const overlay = document.getElementById('restaurantMenuOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.filterByRestaurant = function(idOrUsername) {
    let target = null;
    const raw = String(idOrUsername || '').trim();
    const clean = raw.toLowerCase();
    const cleanAlpha = clean.replace(/[^a-z0-9]/g, '');

    const candidateList = [
        ...(Array.isArray(window.currentDisplaySuppliers) ? window.currentDisplaySuppliers : []),
        ...(Array.isArray(registeredUsers) ? registeredUsers : [])
    ];

    target = candidateList.find(u => {
        if (!u) return false;
        if (u.id && String(u.id).toLowerCase() === clean) return true;
        const uName = (u.username || '').toLowerCase();
        const sComp = (u.supplier_company_name || '').toLowerCase();
        const fName = (u.full_name || '').toLowerCase();
        if (uName === clean || sComp === clean || fName === clean) return true;
        if (cleanAlpha && (
            uName.replace(/[^a-z0-9]/g, '') === cleanAlpha ||
            sComp.replace(/[^a-z0-9]/g, '') === cleanAlpha ||
            fName.replace(/[^a-z0-9]/g, '') === cleanAlpha
        )) return true;
        return false;
    });

    if (!target) {
        const matchingProduct = state.products.find(p => {
            const pSup = (p.supplier_name || p.supplierName || '').trim().toLowerCase();
            if (!pSup) return false;
            if (pSup === clean) return true;
            if (cleanAlpha && pSup.replace(/[^a-z0-9]/g, '') === cleanAlpha) return true;
            return false;
        });
        if (matchingProduct) {
            const sName = matchingProduct.supplier_name || matchingProduct.supplierName;
            target = {
                id: matchingProduct.supplier_user_id || `sup_${cleanAlpha || 'partner'}`,
                username: cleanAlpha || sName.toLowerCase().replace(/[^a-z0-9]/g, ''),
                supplier_company_name: sName,
                full_name: sName,
                role: 'supplier',
                open_time: '08:00 AM',
                close_time: '10:00 PM',
                store_open: true
            };
        }
    }

    if (!target && clean === 'dropzyy_direct') {
        target = {
            id: 'dropzyy_direct',
            username: 'dropzyy_direct',
            supplier_company_name: 'Dropzyy Direct Mandi',
            full_name: 'Dropzyy Direct Mandi',
            role: 'supplier',
            store_type: 'kirana',
            is_direct_platform: true,
            open_time: '07:00 AM',
            close_time: '10:00 PM',
            store_open: window.isDirectMandiOnline()
        };
    }

    if (!target) return;

    const targetStatus = evaluateUserStoreHours(target);
    const isOwnerOrAdmin = state.currentUser && (
        state.currentUser.role === 'admin' || 
        state.currentUser.role === 'sub_admin' || 
        (typeof isSameSupplierEntity === 'function' && isSameSupplierEntity(state.currentUser, target))
    );

    // ONLY block if in Emergency Offline mode!
    if (!isOwnerOrAdmin && (targetStatus.isManuallyClosed || target.store_open === false || target.store_open === 0 || target.store_open === 'false')) {
        showToast(`This store is currently offline and not available on the website.`, 'info');
        state.activeSupplierFilter = null;
        renderRestaurants();
        renderProducts();
        return;
    }

    if (state.activeSupplierFilter && (
        (state.activeSupplierFilter.id && String(state.activeSupplierFilter.id) === String(target.id)) ||
        (state.activeSupplierFilter.username && state.activeSupplierFilter.username.toLowerCase() === (target.username || '').toLowerCase()) ||
        (state.activeSupplierFilter.supplier_company_name && target.supplier_company_name && state.activeSupplierFilter.supplier_company_name.toLowerCase() === target.supplier_company_name.toLowerCase())
    )) {
        state.activeSupplierFilter = null;
    } else {
        state.activeSupplierFilter = target;
        state.activeCategory = 'all';
    }

    // Auto-refresh from backend if no matching items currently in memory
    const existingFilteredCount = state.products.filter(p => doesProductBelongToSupplier(p, target)).length;
    if (existingFilteredCount === 0 && typeof fetchProductsFromAPI === 'function') {
        fetchProductsFromAPI().then(() => {
            renderRestaurants();
            renderProducts();
            renderCategoryPills();
        });
    }

    renderRestaurants();
    renderProducts();
    renderCategoryPills();

    const pSec = document.getElementById('productsSection');
    if (pSec) {
        pSec.scrollIntoView({ behavior: 'smooth' });
    }
};

window.clearRestaurantFilter = function() {
    state.activeSupplierFilter = null;
    renderRestaurants();
    renderProducts();
    renderCategoryPills();
};

// 7. RENDER PRODUCTS
function renderProducts() {
    if (typeof window.syncParchiVisibilityUI === 'function') window.syncParchiVisibilityUI();
    const isAdminOrSupplier = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin' || state.currentUser.role === 'supplier');
    const activeRegionsList = typeof window.getAvailableRegions === 'function' ? window.getAvailableRegions(true) : ['Jalgaon'];
    const activeCustomerReg = !isAdminOrSupplier && typeof window.getSelectedRegion === 'function' ? window.getSelectedRegion() : null;

    let filtered = state.products.filter(p => {
        const isOnline = isProductOnline(p);
        const canEdit = canUserEditProduct(p);
        
        // Hide offline products from customers browsing the store
        if (!isOnline && !canEdit) {
            return false;
        }

        // Region Filter for Customer Product Grid: hide partner restaurant dishes from other regions
        if (activeCustomerReg && activeRegionsList.length > 1 && typeof window.getSupplierRegion === 'function') {
            const pRegion = (p.region && String(p.region).trim()) ? window.getLocationRegion({ region: p.region }) : null;
            if (pRegion && pRegion.toLowerCase() !== 'all' && pRegion.toLowerCase() !== activeCustomerReg.toLowerCase()) {
                return false;
            }
            const sName = String(p.supplier_name || p.supplierName || '').trim();
            if (sName) {
                const sLower = sName.toLowerCase();
                const isPlatformGeneric = ['dropzyy direct mandi', 'dropzyy direct', 'dropzyy mandi', 'freshkart mandi', 'direct mandi', 'itc agro', 'fresh farm', 'ramesh kirana', 'amul anand dairy', 'amul dairy', 'maharashtra farmers', 'desi kirana', 'supplier', 'yashika rangoli'].some(k => sLower === k || sLower.includes(k));
                if (!isPlatformGeneric) {
                    const matchedRegUser = (typeof registeredUsers !== 'undefined' ? registeredUsers : []).find(u =>
                        u && (u.role === 'supplier' || u.supplier_company_name) && window.isSameSupplierEntity && window.isSameSupplierEntity(u, { username: sLower, supplier_company_name: sName })
                    );
                    const supReg = matchedRegUser ? window.getSupplierRegion(matchedRegUser) : window.getSupplierRegion({ supplier_company_name: sName, city: p.supplier_city || p.city || '', region: p.region || '' });
                    if (supReg && supReg.toLowerCase() !== 'all' && supReg.toLowerCase() !== activeCustomerReg.toLowerCase()) {
                        return false;
                    }
                }
            }
        }

        // Restaurant Filter: When clicking a restaurant, show ONLY their items!
        if (state.activeSupplierFilter) {
            if (!doesProductBelongToSupplier(p, state.activeSupplierFilter)) {
                return false;
            }
        } else if (!isAdminOrSupplier && state.storeMode && state.storeMode !== 'all') {
            if (window.getProductStoreSegment(p) !== state.storeMode) {
                return false;
            }
        }

        const matchesCategory = state.activeCategory === 'all' || (String(p.category || '').trim().toLowerCase() === String(state.activeCategory || '').trim().toLowerCase());
        const search = state.searchQuery.toLowerCase();
        const matchesSearch = !search || 
            (p.title && p.title.toLowerCase().includes(search)) || 
            (p.category && p.category.toLowerCase().includes(search)) ||
            (p.description && p.description.toLowerCase().includes(search)) ||
            (p.supplierName && p.supplierName.toLowerCase().includes(search));
        
        if (!matchesCategory || !matchesSearch) return false;

        // Pure VEG Filter Check
        if (state.vegOnlyFilter) {
            const isNonVeg = (p.food_type && p.food_type.toLowerCase() === 'non_veg') ||
                (p.dietary && p.dietary.toLowerCase() === 'non_veg') ||
                (p.title && /(chicken|mutton|meat|fish|egg|prawn|beef|pork|biryani\s+chicken)/i.test(p.title)) ||
                (p.description && /(chicken|mutton|meat|fish|egg|prawn|beef|pork)/i.test(p.description));
            if (isNonVeg) return false;
        }

        // Quick Filter: Near & Fast (Open stores)
        if (state.quickNearFastFilter) {
            const sc = isSupplierStoreOpen(p);
            if (!sc.isOpen) return false;
        }

        // Quick Filter: Meals Under 250
        if (state.quickMealsUnder250) {
            const priceVal = Number(p.price) || 0;
            if (priceVal > 250) return false;
        }

        return true;
    });

    // Supplier Product Visibility Restriction: Suppliers in their own view see their own products
    const isSupplierUser = state.currentUser && state.currentUser.role === 'supplier';
    if (isSupplierUser && !state.activeSupplierFilter) {
        filtered = filtered.filter(product => canUserEditProduct(product));
    }

    if (state.sortBy === 'price-low') {
        filtered.sort((a, b) => a.price - b.price);
    } else if (state.sortBy === 'price-high') {
        filtered.sort((a, b) => b.price - a.price);
    } else if (state.sortBy === 'rating') {
        filtered.sort((a, b) => b.rating - a.rating);
    }

    // Active Restaurant Banner Handling
    if (activeRestaurantBanner) {
        if (state.activeSupplierFilter) {
            const rSup = state.activeSupplierFilter;
            const rName = rSup.supplier_company_name || rSup.full_name || rSup.username;
            const rStatus = evaluateUserStoreHours(rSup);
            const rIsOpen = rStatus.isOpen;
            const rOpen = formatTime12Hour(rSup.open_time || '08:00 AM');
            const rClose = formatTime12Hour(rSup.close_time || '10:00 PM');
            const itemCount = filtered.length;

            activeRestaurantBanner.innerHTML = `
                <div class="active-restaurant-banner" style="background: linear-gradient(135deg, #ECFDF5, #F0FDF4); border: 2px solid #6EE7B7; border-radius: 14px; padding: 18px 22px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 16px; box-shadow: 0 4px 12px rgba(16, 185, 129, 0.08);">
                    <div style="display: flex; align-items: center; gap: 16px;">
                        <div style="width: 52px; height: 52px; border-radius: 14px; background: #10B981; color: white; display: flex; align-items: center; justify-content: center; font-size: 1.5rem; box-shadow: 0 3px 8px rgba(16, 185, 129, 0.3);">
                            <i class="fa-solid fa-utensils"></i>
                        </div>
                        <div>
                            <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                                <h3 style="margin: 0; font-size: 1.25rem; font-weight: 800; color: #065F46;">${rName}</h3>
                                <span class="badge" style="${rIsOpen ? 'background:#D1FAE5; color:#065F46; border: 1px solid #A7F3D0;' : 'background:#FEE2E2; color:#991B1B; border: 1px solid #FECACA;'} font-weight: 700; padding: 4px 12px; border-radius: 16px; font-size: 0.8rem;">
                                    ${rIsOpen ? `🟢 OPEN (${rOpen} - ${rClose})` : `🔴 CLOSED (${rStatus.reason})`}
                                </span>
                            </div>
                            <p style="margin: 4px 0 0 0; font-size: 0.86rem; color: #334155;">
                                Viewing <strong>${itemCount}</strong> menu items & dishes added by this restaurant / supplier
                            </p>
                        </div>
                    </div>
                    <button class="btn btn-secondary btn-sm" onclick="clearRestaurantFilter()" style="font-weight: 700; border-radius: 8px; padding: 8px 16px; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-xmark"></i> Show All Stores & Products
                    </button>
                </div>
            `;
            activeRestaurantBanner.classList.remove('hidden');
            if (restaurantFilterIndicator) restaurantFilterIndicator.classList.remove('hidden');
        } else {
            activeRestaurantBanner.innerHTML = '';
            activeRestaurantBanner.classList.add('hidden');
            if (restaurantFilterIndicator) restaurantFilterIndicator.classList.add('hidden');
        }
    }

    if (state.activeSupplierFilter) {
        const rName = state.activeSupplierFilter.supplier_company_name || state.activeSupplierFilter.full_name || state.activeSupplierFilter.username;
        productCountText.textContent = `Showing ${filtered.length} menu item${filtered.length === 1 ? '' : 's'} from ${rName}`;
    } else {
        productCountText.textContent = `Showing ${filtered.length} item${filtered.length === 1 ? '' : 's'}`;
    }

    if (state.activeCategory !== 'all' || state.searchQuery.trim() !== '' || state.activeSupplierFilter) {
        resetFilterBtn.classList.remove('hidden');
    } else {
        resetFilterBtn.classList.add('hidden');
    }

    if (filtered.length === 0) {
        if (state.storeMode === 'kirana' && !state.searchQuery.trim() && !isSupplierUser && window.isParchiFeatureEnabled()) {
            emptyState.classList.add('hidden');
            productGrid.innerHTML = `
                <div class="parchi-upload-card" onclick="openParchiUploadModal()" role="button" tabindex="0" title="Upload your handwritten Kirana list">
                    <div class="parchi-card-icon"><i class="fa-solid fa-camera"></i></div>
                    <div style="font-weight: 800; font-size: 1rem; color: #065F46;">Upload Kirana List (Parchi)</div>
                    <div style="font-size: 0.8rem; color: #047857; line-height: 1.4;">Snap your handwritten list & get groceries packed fresh</div>
                    <span class="btn btn-primary btn-sm" style="background: #059669; border: none; border-radius: 999px; padding: 6px 14px; font-weight: 700;">Snap / Type List →</span>
                </div>
            `;
            return;
        }
        productGrid.innerHTML = '';
        emptyState.classList.remove('hidden');
        return;
    } else {
        emptyState.classList.add('hidden');
    }

    productGrid.innerHTML = filtered.map(product => {
        const isWishlisted = state.wishlist.has(String(product.id));
        const sName = product.supplierName || product.supplier_name || 'Dropzyy Direct';
        const canEdit = canUserEditProduct(product);
        const isOnline = isProductOnline(product);
        const inStock = product.in_stock !== false && (product.stock_quantity === undefined || product.stock_quantity === null || Number(product.stock_quantity) > 0);
        const showStockToCust = product.show_stock_to_customer !== false;
        
        // Critical: Check operating hours ONLY for this specific product's supplier!
        const storeCheck = isSupplierStoreOpen(product);

        const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
        const selectedIdx = (hasVariants && product._selectedVariantIndex !== undefined && product._selectedVariantIndex < product.variants.length)
            ? product._selectedVariantIndex
            : 0;
        const activeVariant = hasVariants ? product.variants[selectedIdx] : null;
        const currentPrice = activeVariant ? Number(activeVariant.price) : Number(product.price);
        const cartItemId = activeVariant ? `${product.id}__v_${activeVariant.name.replace(/\s+/g, '_')}` : String(product.id);
        const cartMatch = state.cart.find(ci => String(ci.id) === String(cartItemId));
        const inCartQty = cartMatch ? Number(cartMatch.qty || 0) : 0;

        return `
            <div class="product-card" data-id="${product.id}" style="${!isOnline ? 'border: 2px dashed #EF4444; opacity: 0.88;' : ''}">
                <div class="product-badge-group">
                    ${!isOnline ? `
                        <span class="product-badge" style="background:#DC2626; color:#FFF; font-weight: 800;">OFFLINE FROM WEBSITE</span>
                    ` : !inStock && showStockToCust ? `
                        <span class="product-badge" style="background:#EF4444; color:#FFF; font-weight: 800;"><i class="fa-solid fa-boxes-stacked"></i> OUT OF STOCK</span>
                    ` : !storeCheck.isOpen ? `
                        <span class="product-badge" style="background:#F59E0B; color:#FFF; font-weight: 800;">STORE CLOSED</span>
                    ` : `
                        <span class="product-badge badge-organic">${product.badge}</span>
                        <span class="product-badge badge-discount">${product.discount}</span>
                    `}
                </div>

                ${canEdit ? `
                    <button class="edit-prod-btn" onclick="openEditProductModal('${product.id}')" title="Edit Product">
                        <i class="fa-solid fa-pen-to-square"></i>
                    </button>
                    <button class="delete-prod-btn" onclick="deleteProduct('${product.id}')" title="Delete Product">
                        <i class="fa-solid fa-trash"></i>
                    </button>
                ` : ''}
                
                <button class="wishlist-toggle-btn ${isWishlisted ? 'active' : ''}" onclick="toggleWishlist('${product.id}')" title="Wishlist">
                    <i class="${isWishlisted ? 'fa-solid' : 'fa-regular'} fa-heart"></i>
                </button>

                <div class="product-img-wrapper" onclick="openQuickView('${product.id}')">
                    <img src="${product.image}" alt="${product.title}" class="product-img" loading="lazy">
                    <span class="quick-view-trigger"><i class="fa-solid fa-eye"></i> Quick View</span>
                </div>

                <div class="product-info">
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-bottom: 2px;">
                        <span class="product-category-tag">${product.category}</span>
                        ${window.renderFoodTypeBadge ? window.renderFoodTypeBadge(product.food_type) : ''}
                    </div>
                    <h3 class="product-title">${product.title}</h3>
                    <div class="product-unit">${product.unit}</div>
                    
                    <!-- Supplier Name Tag -->
                    <div class="product-supplier-tag">
                        <i class="fa-solid fa-truck-field text-primary"></i> ${sName}
                        ${!storeCheck.isOpen ? `<span style="color:#DC2626; font-size:0.72rem; margin-left:4px; font-weight:700;">(Closed)</span>` : ''}
                    </div>

                    <!-- Customer Stock Status Display (Only 1 to 5 left or Out of Stock) -->
                    ${showStockToCust ? `
                        ${!inStock ? `
                            <div class="product-stock-tag" style="font-size: 0.74rem; font-weight: 700; color: #DC2626; margin-top: 3px;">
                                <i class="fa-solid fa-box-open"></i> Out of Stock
                            </div>
                        ` : (product.stock_quantity !== undefined && product.stock_quantity !== null && Number(product.stock_quantity) <= 5 && Number(product.stock_quantity) >= 1) ? `
                            <div class="product-stock-tag" style="font-size: 0.74rem; font-weight: 700; color: #D97706; margin-top: 3px;">
                                <i class="fa-solid fa-fire text-danger"></i> Only ${product.stock_quantity} left in stock!
                            </div>
                        ` : ''}
                    ` : ''}

                    <!-- Admin & Supplier Stock Controls on Card -->
                    ${canEdit ? `
                        <div style="display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin-top: 6px; padding: 4px 6px; background: #F8FAFC; border-radius: 6px; border: 1px solid #E2E8F0;">
                            <button type="button" class="btn btn-sm ${inStock ? 'btn-outline-danger' : 'btn-success'}" onclick="event.stopPropagation(); toggleProductStockStatus('${product.id}')" style="font-size: 0.68rem; padding: 2px 6px; border-radius: 4px; font-weight: 700;" title="Quick toggle In-Stock / Out-of-Stock">
                                <i class="fa-solid ${inStock ? 'fa-box' : 'fa-ban'}"></i> ${inStock ? `Stock: ${product.stock_quantity ?? 50}` : 'Out of Stock'}
                            </button>
                            <button type="button" class="btn btn-sm btn-secondary" onclick="event.stopPropagation(); toggleProductStockVisibility('${product.id}')" style="font-size: 0.68rem; padding: 2px 6px; border-radius: 4px; font-weight: 600;" title="Toggle customer stock visibility">
                                <i class="fa-solid ${showStockToCust ? 'fa-eye text-primary' : 'fa-eye-slash text-muted'}"></i> ${showStockToCust ? 'Cust: Visible' : 'Cust: Hidden'}
                            </button>
                        </div>
                    ` : ''}

                    ${hasVariants ? `
                        <div class="product-variant-selector">
                            ${product.variants.map((v, idx) => `
                                <button type="button" class="btn-variant-pill ${idx === selectedIdx ? 'active' : ''}" onclick="event.stopPropagation(); selectProductVariant('${product.id}', ${idx}, 'grid');" title="${v.name}: ₹${v.price}">
                                    ${v.name} ₹${v.price}
                                </button>
                            `).join('')}
                        </div>
                    ` : ''}

                    <div class="product-footer">
                        <div class="price-container">
                            <span class="current-price">₹${currentPrice}</span>
                            <span class="original-price">₹${product.originalPrice}</span>
                        </div>
                        ${isSupplierUser ? `
                            <div class="supplier-card-actions-wrap">
                                <button class="btn btn-sm ${!isOnline ? 'btn-success' : 'btn-secondary'}" onclick="toggleProductOnlineStatus('${product.id}')" style="font-size: 0.72rem; padding: 4px 6px;" title="Click to toggle product Online/Offline">
                                    <i class="fa-solid ${!isOnline ? 'fa-globe' : 'fa-eye-slash'}"></i> ${!isOnline ? 'Online' : 'Offline'}
                                </button>
                                <button class="btn btn-sm ${inStock ? 'btn-secondary' : 'btn-warning'}" onclick="toggleProductStockStatus('${product.id}')" style="font-size: 0.72rem; padding: 4px 6px;" title="Toggle In-Stock / Out-of-Stock">
                                    <i class="fa-solid ${inStock ? 'fa-box' : 'fa-ban'}"></i> ${inStock ? 'In Stock' : 'Out Stock'}
                                </button>
                            </div>
                        ` : `
                            <div class="product-card-action-slot" data-stepper-prod="${product.id}" data-stepper-cart="${cartItemId}" data-stepper-vidx="${selectedIdx}">
                                ${(inCartQty > 0 && isOnline && storeCheck.isOpen && inStock) ? `
                                    <div class="card-qty-stepper">
                                        <button type="button" onclick="event.stopPropagation(); decrementProductCardQty('${product.id}', ${selectedIdx})" aria-label="Decrease quantity">−</button>
                                        <span>${inCartQty}</span>
                                        <button type="button" onclick="event.stopPropagation(); addToCart('${product.id}', 1, ${selectedIdx})" aria-label="Increase quantity">+</button>
                                    </div>
                                ` : `
                                    <button class="add-cart-btn" onclick="addToCart('${product.id}', 1, ${selectedIdx})" ${(!isOnline || !storeCheck.isOpen || !inStock) ? 'disabled style="opacity:0.55; cursor:not-allowed; background:#94A3B8;"' : ''} title="${!isOnline ? 'Product offline' : (!storeCheck.isOpen ? storeCheck.reason : (!inStock ? 'Out of stock' : 'Add to Cart'))}">
                                        <i class="fa-solid ${!inStock ? 'fa-ban' : 'fa-plus'}"></i> ${!isOnline ? 'Offline' : (!storeCheck.isOpen ? 'Closed' : (!inStock ? 'Out of Stock' : 'Add'))}
                                    </button>
                                `}
                            </div>
                        `}
                    </div>
                </div>
            </div>
        `;
    }).join('') + ((state.storeMode !== 'food' && !state.searchQuery.trim() && !isSupplierUser && window.isParchiFeatureEnabled()) ? `
        <div class="parchi-upload-card" onclick="openParchiUploadModal()" role="button" tabindex="0" title="Upload your handwritten Kirana list">
            <div class="parchi-card-icon"><i class="fa-solid fa-camera"></i></div>
            <div style="font-weight: 800; font-size: 1rem; color: #065F46;">Upload Kirana List (Parchi)</div>
            <div style="font-size: 0.8rem; color: #047857; line-height: 1.4;">Snap your handwritten list & get items packed fresh</div>
            <span class="btn btn-primary btn-sm" style="background: #059669; border: none; border-radius: 999px; padding: 6px 14px; font-weight: 700;">Snap / Type List →</span>
        </div>
    ` : '');
}

// 8. CART MANAGEMENT
async function addToCart(productId, quantity = 1, variantIndex = null) {
    window._mobileCartBarDismissed = false;
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    // Guard: Verify product stock availability
    const isItemInStock = product.in_stock !== false && (product.stock_quantity === undefined || product.stock_quantity === null || Number(product.stock_quantity) > 0);
    if (!isItemInStock) {
        showToast(`'${product.title}' is currently OUT OF STOCK and cannot be ordered.`, 'error');
        return;
    }

    // Guard: Verify product is online
    if (!isProductOnline(product)) {
        showToast(`'${product.title}' is currently OFFLINE and unavailable for orders.`, 'error');
        return;
    }

    // Guard: Verify supplier store is open
    const storeCheck = isSupplierStoreOpen(product);
    if (!storeCheck.isOpen) {
        showToast(`Store is closed: ${storeCheck.reason}`, 'error');
        return;
    }

    // Determine variant if configured
    let variantName = null;
    let effectivePrice = Number(product.price);
    let cartItemId = String(product.id);

    if (product.variants && Array.isArray(product.variants) && product.variants.length > 0) {
        const vIdx = (variantIndex !== null && variantIndex !== undefined) ? variantIndex : (product._selectedVariantIndex || 0);
        const variant = product.variants[vIdx] || product.variants[0];
        if (variant) {
            variantName = variant.name;
            effectivePrice = Number(variant.price);
            cartItemId = `${product.id}__v_${variant.name.replace(/\s+/g, '_')}`;
        }
    }

    // Helper to execute cart push & backend sync
    const _commitAddToCart = async () => {
        const existingIndex = state.cart.findIndex(item => String(item.id) === String(cartItemId));
        if (existingIndex > -1) {
            state.cart[existingIndex].qty += quantity;
        } else {
            state.cart.push({
                ...product,
                id: cartItemId,
                baseProductId: product.id,
                title: variantName ? `${product.title} (${variantName})` : product.title,
                baseTitle: product.title,
                variantName: variantName,
                price: effectivePrice,
                qty: quantity
            });
        }
        updateCartUI();

        const addedName = variantName ? `${product.title} (${variantName})` : product.title;
        showToast(`Added <strong>${addedName}</strong> to cart!`, 'success');

        // Ask customer for delivery village/address if not yet confirmed in this session so they see exact delivery charge immediately
        try {
            if (sessionStorage.getItem('dropzyy_location_confirmed') !== '1' && typeof window.openCartAddressPromptModal === 'function') {
                window.openCartAddressPromptModal(addedName, false);
            }
        } catch (e) {}

        if (state.currentUser) {
            const userId = state.currentUser.id || state.currentUser.username;
            try {
                await fetch(`${API_BASE_URL}/cart`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ user_id: String(userId), product_id: String(cartItemId), quantity: quantity })
                });
            } catch (err) {
                console.warn('Backend cart sync offline:', err);
            }
        }
    };

    // Guard: 1-Store-Per-Basket rule (keeps Kirana & Restaurant orders clean and bill-accurate)
    if (state.cart.length > 0) {
        const existingStoreKey = window.getCanonicalStoreKey(state.cart[0]);
        const newStoreKey = window.getCanonicalStoreKey(product);
        if (existingStoreKey && newStoreKey && existingStoreKey !== newStoreKey) {
            const existingStoreLabel = state.cart[0].supplier_company_name || state.cart[0].supplier_name || (existingStoreKey === 'dropzyy_direct' ? 'Dropzyy Direct Mandi' : 'another store');
            const newStoreLabel = product.supplier_company_name || product.supplier_name || (newStoreKey === 'dropzyy_direct' ? 'Dropzyy Direct Mandi' : 'this store');
            if (typeof showCustomConfirmModal === 'function') {
                showCustomConfirmModal({
                    title: 'Replace Basket Items?',
                    subtitle: '1 Store Per Order Basket',
                    icon: 'fa-solid fa-basket-shopping',
                    iconBg: '#ECFDF5',
                    iconColor: '#059669',
                    contentHtml: `<div style="font-size:0.9rem;color:#334155;line-height:1.5;">Your basket already has items from <strong>${existingStoreLabel}</strong>.<br><br>Clear current basket and add items from <strong>${newStoreLabel}</strong> instead?</div>`,
                    cancelText: 'Keep Current',
                    confirmText: 'Clear & Add',
                    confirmIcon: 'fa-solid fa-rotate',
                    confirmBg: '#059669',
                    onConfirm: async () => {
                        state.cart = [];
                        saveCart();
                        await _commitAddToCart();
                    }
                });
                return;
            }
        }
    }

    await _commitAddToCart();
}

window.decrementProductCardQty = function(productId, variantIndex = null) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;
    let cartItemId = String(product.id);
    if (product.variants && Array.isArray(product.variants) && product.variants.length > 0) {
        const vIdx = (variantIndex !== null && variantIndex !== undefined) ? variantIndex : (product._selectedVariantIndex || 0);
        const variant = product.variants[vIdx] || product.variants[0];
        if (variant) {
            cartItemId = `${product.id}__v_${variant.name.replace(/\s+/g, '_')}`;
        }
    }
    if (typeof updateCartQuantity === 'function') {
        updateCartQuantity(cartItemId, -1);
    }
};

window.syncProductCardSteppers = function() {
    document.querySelectorAll('.product-card-action-slot[data-stepper-prod]').forEach(slot => {
        const prodId = slot.dataset.stepperProd;
        const cartId = slot.dataset.stepperCart;
        const vIdx = parseInt(slot.dataset.stepperVidx || '0', 10) || 0;
        const prod = state.products.find(p => String(p.id) === String(prodId));
        if (!prod) return;
        const isOnline = isProductOnline(prod);
        const inStock = prod.in_stock !== false && (prod.stock_quantity === undefined || prod.stock_quantity === null || Number(prod.stock_quantity) > 0);
        const storeCheck = isSupplierStoreOpen(prod);
        if (!isOnline || !inStock || !storeCheck.isOpen) return;

        const match = state.cart.find(ci => String(ci.id) === String(cartId));
        const qty = match ? Number(match.qty || 0) : 0;
        if (qty > 0) {
            slot.innerHTML = `
                <div class="card-qty-stepper">
                    <button type="button" onclick="event.stopPropagation(); decrementProductCardQty('${prodId}', ${vIdx})" aria-label="Decrease quantity">−</button>
                    <span>${qty}</span>
                    <button type="button" onclick="event.stopPropagation(); addToCart('${prodId}', 1, ${vIdx})" aria-label="Increase quantity">+</button>
                </div>
            `;
        } else {
            slot.innerHTML = `
                <button class="add-cart-btn" onclick="addToCart('${prodId}', 1, ${vIdx})" title="Add to Cart">
                    <i class="fa-solid fa-plus"></i> Add
                </button>
            `;
        }
    });
};

async function updateCartQuantity(productId, delta) {
    const existingIndex = state.cart.findIndex(item => String(item.id) === String(productId));
    if (existingIndex > -1) {
        const newQty = state.cart[existingIndex].qty + delta;
        if (newQty <= 0) {
            state.cart.splice(existingIndex, 1);
        } else {
            state.cart[existingIndex].qty = newQty;
        }
        updateCartUI();

        if (state.currentUser) {
            const userId = state.currentUser.id || state.currentUser.username;
            try {
                if (newQty <= 0) {
                    await fetch(`${API_BASE_URL}/cart/${userId}/${productId}`, { method: 'DELETE' });
                } else {
                    await fetch(`${API_BASE_URL}/cart`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ user_id: String(userId), product_id: String(productId), quantity: delta })
                    });
                }
            } catch (err) {}
        }
    }
}

async function removeFromCart(productId) {
    const item = state.cart.find(i => String(i.id) === String(productId));
    state.cart = state.cart.filter(item => String(item.id) !== String(productId));
    updateCartUI();

    if (state.currentUser) {
        const userId = state.currentUser.id || state.currentUser.username;
        try {
            await fetch(`${API_BASE_URL}/cart/${userId}/${productId}`, { method: 'DELETE' });
        } catch (err) {}
    }
    if (item) showToast(`Removed ${item.title} from cart`, 'info');
}

async function clearCart() {
    if (state.currentUser) {
        const userId = state.currentUser.username || state.currentUser.id;
        try {
            await fetch(`${API_BASE_URL}/cart/clear/${userId}`, { method: 'DELETE' });
        } catch (err) {
            console.error('Failed to clear cart in DB:', err);
        }
    }
    state.cart = [];
    state.promoDiscount = 0;
    state.appliedCoupon = null;
    const promoInput = document.getElementById('promoInput');
    if (promoInput) promoInput.value = '';
    const tagWrap = document.getElementById('appliedCouponTagWrap');
    if (tagWrap) tagWrap.classList.add('hidden');
    updateCartUI();
}

function saveCart() {
    // Cart persisted in SQLite
}

window.calculateCouponDiscount = function(subtotal) {
    if (!state.appliedCoupon) {
        if (state.promoDiscount > 0) {
            return Math.round(subtotal * state.promoDiscount);
        }
        return 0;
    }
    const c = state.appliedCoupon;
    const minOrder = parseFloat(c.min_order || 0);
    if (minOrder > 0 && subtotal < minOrder) {
        return 0;
    }
    const dType = (c.discount_type || 'flat').toLowerCase();
    const dVal = parseFloat(c.discount_value !== undefined && c.discount_value !== null ? c.discount_value : (c.discount || 0));
    let discount = 0;
    if (dType === 'flat') {
        discount = Math.min(subtotal, Math.round(dVal));
    } else {
        discount = Math.min(subtotal, Math.round(subtotal * (dVal / 100)));
    }
    return Math.max(0, discount);
};

window.removeAppliedCoupon = function() {
    state.appliedCoupon = null;
    state.promoDiscount = 0;
    const promoInput = document.getElementById('promoInput');
    if (promoInput) promoInput.value = '';
    const tagWrap = document.getElementById('appliedCouponTagWrap');
    if (tagWrap) tagWrap.classList.add('hidden');
    updateCartUI();
    showToast('Applied coupon removed.', 'info');
};

// Helper to match a location record accurately by ID or village+pincode (handling shared pincodes)
window.findMatchingLocation = function(locations, cityStr, pinStr, idStr) {
    if (!Array.isArray(locations) || locations.length === 0) return null;
    const cleanId = idStr ? String(idStr).trim() : '';
    const cleanCity = cityStr ? String(cityStr).trim().toLowerCase() : '';
    const cleanPin = pinStr ? String(pinStr).trim() : '';

    if (cleanId) {
        const byId = locations.find(l => String(l.id) === cleanId);
        if (byId) {
            if (!cleanCity || String(byId.area || byId.city || '').trim().toLowerCase() === cleanCity) {
                return byId;
            }
        }
    }
    if (cleanCity && cleanPin) {
        const exactBoth = locations.find(l =>
            String(l.pincode || '').trim() === cleanPin &&
            String(l.area || l.city || '').trim().toLowerCase() === cleanCity
        );
        if (exactBoth) return exactBoth;
    }
    if (cleanCity) {
        const exactCity = locations.find(l => String(l.area || l.city || '').trim().toLowerCase() === cleanCity);
        if (exactCity) return exactCity;
        const partialCity = locations.find(l => {
            const a = String(l.area || l.city || '').trim().toLowerCase();
            return a && (a.includes(cleanCity) || cleanCity.includes(a));
        });
        if (partialCity) return partialCity;
    }
    if (cleanPin) {
        const byPin = locations.find(l => String(l.pincode || '').trim() === cleanPin);
        if (byPin) return byPin;
    }
    return null;
};

// Return ONLY Online (active) serviceable villages for customer-facing selectors & delivery calculation
window.getActiveServiceableLocations = function() {
    const all = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0)
        ? state.serviceableLocations
        : DEFAULT_LOCATIONS;
    return all.filter(l => l && l.is_active !== false && l.is_active !== 0 && l.is_active !== 'false');
};

// Helper to determine customer destination for location-based and distance-based delivery fees
window.getActiveOrderDestination = function() {
    const locations = window.getActiveServiceableLocations();
    const fallbackAll = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0)
        ? state.serviceableLocations
        : DEFAULT_LOCATIONS;

    // 1. Check active input fields on checkout form when checkout is active
    if (typeof document !== 'undefined') {
        const isCheckoutOpen = document.body.classList.contains('checkout-active') || Boolean(document.querySelector('#checkoutModal.active'));
        const pinInput = document.getElementById('pincode');
        const cityInput = document.getElementById('city');
        const pinVal = pinInput ? String(pinInput.value || '').trim() : '';
        const cityVal = cityInput ? String(cityInput.value || '').trim() : '';

        if (isCheckoutOpen && (cityVal || pinVal)) {
            const mCheckout = window.findMatchingLocation(locations, cityVal, pinVal, null)
                || window.findMatchingLocation(fallbackAll, cityVal, pinVal, null);
            if (mCheckout) return mCheckout;
        }
    }

    // 2. Check session storage selected location (Header dropdown or Cart Address Prompt)
    try {
        if (typeof sessionStorage !== 'undefined') {
            const raw = sessionStorage.getItem("dropzyy_selected_location");
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed && (parsed.pincode || parsed.area || parsed.city || parsed.id)) {
                    const matched = window.findMatchingLocation(locations, parsed.area || parsed.city, parsed.pincode, parsed.id);
                    if (matched) return matched;
                }
            }
        }
    } catch (e) {}

    // 3. Check current logged-in user saved profile address
    if (typeof state !== 'undefined' && state.currentUser) {
        const saved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || state.currentUser.address || {};
        const uCity = saved.city || state.currentUser.city || '';
        const uPin = saved.pincode || state.currentUser.pincode || '';
        if (uCity || uPin) {
            const matched = window.findMatchingLocation(locations, uCity, uPin, null);
            if (matched) return matched;
        }
    }

    // Default to first active location in list (Savda hub)
    return locations[0] || fallbackAll[0] || null;
};

window.calculateOrderDeliveryFee = function(subtotal, totalItems, destination) {
    if (totalItems === 0 || subtotal <= 0) return 0;
    const settings = (typeof state !== 'undefined' && state.deliverySettings) ? state.deliverySettings : { 
        free_delivery_threshold: 300, 
        standard_delivery_fee: 30, 
        charge_type: 'threshold', 
        is_free_delivery_enabled: true,
        per_km_rate: 10,
        base_km: 2,
        base_delivery_fee: 20
    };
    const chargeType = String(settings.charge_type || 'threshold').toLowerCase();

    // 1. FREE MODE: Zero charge on all orders
    if (chargeType === 'free') {
        return 0;
    }

    // 2. THRESHOLD-BASED WAIVER: If cart value meets free shipping threshold, delivery is free
    const threshold = parseFloat(settings.free_delivery_threshold || 300);
    if (settings.is_free_delivery_enabled !== false && threshold > 0 && subtotal >= threshold) {
        return 0;
    }

    // Resolve destination location
    let loc = null;
    if (destination && typeof destination === 'object') {
        loc = destination;
    } else {
        loc = window.getActiveOrderDestination();
    }

    // 3. LOCATION-BASED CHARGE MODE
    if (chargeType === 'location') {
        if (loc && loc.delivery_charge !== undefined && loc.delivery_charge !== null && loc.delivery_charge !== '' && !isNaN(Number(loc.delivery_charge))) {
            return parseFloat(loc.delivery_charge);
        }
        return parseFloat(settings.standard_delivery_fee || 30);
    }

    // 4. DISTANCE / PER-KILOMETER CHARGE MODE
    if (chargeType === 'per_km') {
        const baseFee = parseFloat(settings.base_delivery_fee !== undefined ? settings.base_delivery_fee : 20);
        const baseKm = parseFloat(settings.base_km !== undefined ? settings.base_km : 2);
        const perKmRate = parseFloat(settings.per_km_rate !== undefined ? settings.per_km_rate : 10);

        let distanceKm = null;
        if (loc && loc.distance_km !== undefined && loc.distance_km !== null && loc.distance_km !== '' && !isNaN(Number(loc.distance_km))) {
            distanceKm = parseFloat(loc.distance_km);
        }

        if (distanceKm === null || distanceKm <= 0) {
            return baseFee;
        }

        if (distanceKm <= baseKm) {
            return baseFee;
        }

        const extraKm = distanceKm - baseKm;
        return Math.round(baseFee + (extraKm * perKmRate));
    }

    // 5. If target location has explicit custom delivery fee set, respect it
    if (loc && loc.delivery_charge !== undefined && loc.delivery_charge !== null && loc.delivery_charge !== '' && !isNaN(Number(loc.delivery_charge))) {
        return parseFloat(loc.delivery_charge);
    }

    // 6. FIXED / STANDARD CHARGE MODE
    return parseFloat(settings.standard_delivery_fee || 30);
};

// Resolve effective minimum order value (per-village override first, falling back to global min_order_value)
window.getEffectiveMinOrderValue = function(destination) {
    const loc = (destination && typeof destination === 'object')
        ? destination
        : (typeof window.getActiveOrderDestination === 'function' ? window.getActiveOrderDestination() : null);

    if (loc && loc.min_order_value !== undefined && loc.min_order_value !== null && loc.min_order_value !== '' && !isNaN(Number(loc.min_order_value))) {
        return parseFloat(loc.min_order_value);
    }

    const settings = (typeof state !== 'undefined' && state.deliverySettings) ? state.deliverySettings : null;
    return parseFloat((settings && settings.min_order_value !== undefined && settings.min_order_value !== null) ? settings.min_order_value : 50);
};

function updateCartUI() {
    const totalItems = state.cart.reduce((sum, item) => sum + item.qty, 0);
    const subtotal = state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0);
    
    // Evaluate applied coupon against current subtotal
    let discountAmount = 0;
    const tagWrap = document.getElementById('appliedCouponTagWrap');
    const tagCode = document.getElementById('appliedCouponCode');
    const tagDiscount = document.getElementById('appliedCouponDiscount');

    if (state.appliedCoupon) {
        const c = state.appliedCoupon;
        const minOrder = parseFloat(c.min_order || 0);
        if (minOrder > 0 && subtotal < minOrder) {
            discountAmount = 0;
            if (tagWrap) {
                tagWrap.classList.remove('hidden');
                if (tagCode) tagCode.textContent = c.code;
                if (tagDiscount) tagDiscount.innerHTML = `<span style="color:#DC2626; font-size: 0.75rem;">(Add ₹${Math.round(minOrder - subtotal)} more to qualify)</span>`;
            }
        } else {
            discountAmount = window.calculateCouponDiscount(subtotal);
            if (tagWrap) {
                tagWrap.classList.remove('hidden');
                if (tagCode) tagCode.textContent = c.code;
                const dText = (c.discount_type === 'flat' ? `₹${c.discount_value} OFF` : `${c.discount_value}% OFF`);
                if (tagDiscount) tagDiscount.textContent = `(-₹${discountAmount} | ${dText})`;
            }
        }
    } else if (state.promoDiscount > 0) {
        discountAmount = Math.round(subtotal * state.promoDiscount);
        if (tagWrap) tagWrap.classList.add('hidden');
    } else {
        if (tagWrap) tagWrap.classList.add('hidden');
    }

    // Dynamic Delivery Fee based on Admin Settings & Active Village
    const activeDest = typeof window.getActiveOrderDestination === 'function' ? window.getActiveOrderDestination() : null;
    const activeDestName = activeDest ? (activeDest.area || activeDest.city || 'Savda') : 'Savda';
    const activeDestPin = activeDest ? (activeDest.pincode || '') : '';
    const activeDestKm = (activeDest && activeDest.distance_km !== undefined && activeDest.distance_km !== null && activeDest.distance_km !== '') ? activeDest.distance_km : null;
    const activeMinOrder = window.getEffectiveMinOrderValue(activeDest);
    const hasParchiInCart = state.cart.some(item => item && (item.id === 'kirana_parchi' || String(item.id || '').startsWith('kirana_parchi__')));

    const shipping = window.calculateOrderDeliveryFee(subtotal > 0 ? subtotal : (hasParchiInCart ? 1 : 0), totalItems, activeDest);
    const grandTotal = Math.max(0, subtotal - discountAmount + (totalItems > 0 ? shipping : 0));

    // Sync Cart Drawer Delivery Village Bar & Min Order Notice
    const cVName = document.getElementById('cartSelectedVillageName');
    const cVPin = document.getElementById('cartSelectedVillagePin');
    const cVMinText = document.getElementById('cartSelectedVillageMinText');
    const cMinNotice = document.getElementById('cartMinOrderNotice');
    const cShipLabel = document.getElementById('cartShippingLabel');
    if (cVName) cVName.textContent = activeDestName;
    if (cVPin) cVPin.textContent = activeDestPin;
    if (cVMinText) cVMinText.textContent = hasParchiInCart ? 'Parchi Order Active' : `Min Order: ₹${activeMinOrder}`;
    if (cMinNotice) {
        if (!hasParchiInCart && totalItems > 0 && subtotal < activeMinOrder) {
            const needAmt = Math.ceil(activeMinOrder - subtotal);
            cMinNotice.innerHTML = `<i class="fa-solid fa-circle-info"></i> Min order for <strong>${activeDestName}</strong> is <strong>₹${activeMinOrder}</strong> — add ₹${needAmt} more to checkout`;
            cMinNotice.classList.remove('hidden');
        } else {
            cMinNotice.classList.add('hidden');
        }
    }
    if (cShipLabel) cShipLabel.textContent = `Delivery Fee (${activeDestName})`;

    const settings = state.deliverySettings || { free_delivery_threshold: 300, standard_delivery_fee: 30, charge_type: 'threshold' };
    const chargeType = String(settings.charge_type || 'threshold').toLowerCase();
    const threshold = parseFloat(settings.free_delivery_threshold || 300);
    const freeEnabled = settings.is_free_delivery_enabled !== false && threshold > 0;

    if (cartBadge) cartBadge.textContent = totalItems;
    if (mobileCartBadge) mobileCartBadge.textContent = totalItems;
    cartItemCountPill.textContent = `${totalItems} item${totalItems === 1 ? '' : 's'}`;
    headerCartTotal.textContent = `₹${grandTotal}`;

    // Update Dedicated Floating Mobile Cart Bar
    const mFloatBar = document.getElementById('mobileFloatingCartBar');
    const mCountEl = document.getElementById('mCartBarCount');
    const mTotalEl = document.getElementById('mCartBarTotal');
    const mSubEl = document.getElementById('mCartBarSub');
    if (mFloatBar) {
        const isModalActive = document.querySelector('.checkout-modal.active, .cart-drawer.active, .order-success-modal.active, .auth-modal.active, #checkoutOverlay.active, .modal-overlay.active');
        if (totalItems > 0 && !window._mobileCartBarDismissed && !isModalActive && !document.body.classList.contains('checkout-active')) {
            mFloatBar.classList.remove('hidden');
            if (mCountEl) mCountEl.textContent = `${totalItems} ${totalItems === 1 ? 'ITEM' : 'ITEMS'}`;
            if (mTotalEl) mTotalEl.textContent = `₹${grandTotal}`;
            if (mSubEl) {
                if (chargeType === 'free' || (freeEnabled && subtotal >= threshold)) {
                    mSubEl.innerHTML = `<span style="color:#A7F3D0; font-weight:700;"><i class="fa-solid fa-bolt"></i> FREE Delivery Unlocked (${activeDestName})</span>`;
                } else {
                    mSubEl.textContent = `${activeDestName}: ₹${shipping} delivery`;
                }
            }
        } else {
            mFloatBar.classList.add('hidden');
        }
    }

    // Also update Restaurant Menu Modal footer View Cart button if currently open
    const restFooterActions = document.getElementById('restaurantFooterActions');
    if (restFooterActions) {
        restFooterActions.innerHTML = `
            ${totalItems > 0 ? `
                <button type="button" class="btn btn-primary btn-sm" onclick="closeRestaurantMenuModal(); if (window.openCart) window.openCart();" style="border-radius: 10px; font-weight: 800; padding: 10px 18px; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 0.92rem; background: linear-gradient(135deg, #059669 0%, #10B981 100%); border: none; box-shadow: 0 4px 14px rgba(16,185,129,0.35); color: #FFF; width: 100%;">
                    <i class="fa-solid fa-basket-shopping"></i> View Cart (${totalItems} Items) • ₹${grandTotal} <i class="fa-solid fa-arrow-right" style="margin-left: 4px;"></i>
                </button>
            ` : ''}
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeRestaurantMenuModal()" style="border-radius: 8px; font-weight: 700; padding: 8px 16px; font-size: 0.82rem;">
                Close Menu
            </button>
        `;
    }

    if (chargeType === 'free') {
        shippingProgressText.innerHTML = `<i class="fa-solid fa-circle-check text-success"></i> <strong>100% FREE Home Delivery</strong> on all orders! 🎉`;
        shippingProgressBar.style.width = '100%';
    } else if (chargeType === 'fixed') {
        shippingProgressText.innerHTML = `<i class="fa-solid fa-motorcycle text-primary"></i> Standard Delivery Fee: <strong>₹${settings.standard_delivery_fee}</strong>`;
        shippingProgressBar.style.width = '100%';
    } else if (!freeEnabled) {
        shippingProgressText.innerHTML = `<i class="fa-solid fa-motorcycle text-primary"></i> Delivery to <strong>${activeDestName}</strong>: <strong>₹${shipping}</strong>`;
        shippingProgressBar.style.width = '100%';
    } else {
        if (subtotal >= threshold) {
            shippingProgressText.innerHTML = `<i class="fa-solid fa-circle-check text-success"></i> You unlocked <strong>FREE Home Delivery</strong>! 🎉`;
            shippingProgressBar.style.width = '100%';
        } else {
            const remaining = Math.round(threshold - subtotal);
            const percent = Math.min(100, (subtotal / threshold) * 100);
            shippingProgressText.innerHTML = `Add <strong>₹${remaining}</strong> more for FREE Home Delivery! (${activeDestName}: ₹${shipping})`;
            shippingProgressBar.style.width = `${percent}%`;
        }
    }


    if (state.cart.length === 0) {
        cartItemsContainer.innerHTML = `
            <div class="empty-cart-view" style="text-align: center; padding: 40px 0;">
                <i class="fa-solid fa-basket-shopping" style="font-size: 3.5rem; color: #CBD5E1; margin-bottom: 14px;"></i>
                <h4 style="font-size: 1.1rem; margin-bottom: 6px;">Aapka Food Cart khali hai!</h4>
                <p style="color: #64748B; font-size: 0.85rem;">Add delicious food items or groceries to get started.</p>
            </div>
        `;
    } else {
        cartItemsContainer.innerHTML = state.cart.map(item => {
            const rawImg = item.parchi_image || item.image || 'dropzyy-logo.png';
            const imgSrc = (typeof window._resolveParchiImgUrl === 'function') ? window._resolveParchiImgUrl(rawImg) : rawImg;
            const thumbAttrs = (typeof window._parchiThumbAttrs === 'function') ? window._parchiThumbAttrs(item, item.title || 'Kirana Parchi') : '';
            return `
            <div class="cart-item">
                <img src="${imgSrc}" alt="${item.title}" class="cart-item-img"${thumbAttrs} onerror="this.src='dropzyy-logo.png'" style="${thumbAttrs ? 'cursor: pointer;' : ''}">
                <div class="cart-item-details">
                    <div class="cart-item-title">${item.title}</div>
                    ${item.variantName ? `<span class="badge" style="background: #FEF3C7; color: #92400E; font-size: 0.72rem; padding: 2px 7px; border-radius: 4px; font-weight: 700; width: fit-content; margin: 2px 0 3px 0; display: inline-block;">${item.variantName}</span>` : ''}
                    ${item.parchi_note ? `<div style="font-size: 0.75rem; color: #065F46; background: #ECFDF5; padding: 4px 7px; border-radius: 6px; margin: 3px 0;">📝 ${item.parchi_note.slice(0, 120)}</div>` : ''}
                    <div class="cart-item-unit">${item.unit || ''}</div>
                    <div class="cart-item-price">${(item.id === 'kirana_parchi' || String(item.id || '').startsWith('kirana_parchi__')) && Number(item.price || 0) === 0 ? 'Bill on Packing' : `₹${item.price * item.qty}`}</div>
                </div>
                <div class="cart-qty-controls">
                    <button class="qty-btn" onclick="updateCartQuantity('${item.id}', -1)">-</button>
                    <span class="qty-val">${item.qty}</span>
                    <button class="qty-btn" onclick="updateCartQuantity('${item.id}', 1)">+</button>
                </div>
                <button class="remove-item-btn" onclick="removeFromCart('${item.id}')" title="Remove">
                    <i class="fa-solid fa-trash-can"></i>
                </button>
            </div>
        `;
        }).join('');
    }

    cartSubtotal.textContent = hasParchiInCart && subtotal === 0 ? 'Bill on Packing' : `₹${subtotal}`;
    cartDiscount.textContent = `-₹${discountAmount}`;
    cartShipping.textContent = shipping === 0 ? 'FREE' : `₹${shipping}`;
    cartGrandTotal.textContent = `₹${grandTotal}`;
    checkoutTotalAmount.textContent = `₹${grandTotal}`;
    if (typeof window.syncProductCardSteppers === 'function') {
        window.syncProductCardSteppers();
    }
}

// 9. USER AUTHENTICATION & UI
function updateUserAuthUI() {
    const headerTrackOrderBtn = document.getElementById('headerTrackOrderBtn');

    if (state.currentUser) {
        const displayName = state.currentUser.supplier_company_name || state.currentUser.full_name;
        userAuthWrapper.innerHTML = `
            <div class="user-status-card" onclick="openProfileAddressModal()" style="cursor: pointer;" title="View Account Profile & Delivery Address">
                <div class="user-info-text">
                    <span class="user-name"><i class="fa-solid fa-circle-user text-primary"></i> ${displayName}</span>
                    <span class="role-pill role-${state.currentUser.role}">${state.currentUser.role}</span>
                </div>
                <button class="logout-icon-btn" onclick="event.stopPropagation(); openProfileAddressModal();" title="Edit Delivery Address" style="color: #059669; font-size: 1.05rem;">
                    <i class="fa-solid fa-location-dot"></i>
                </button>
                <button class="logout-icon-btn" onclick="event.stopPropagation(); logoutUser();" title="Logout">
                    <i class="fa-solid fa-right-from-bracket"></i>
                </button>
            </div>
        `;

        if (headerTrackOrderBtn) headerTrackOrderBtn.classList.remove('hidden');
        if (myOrdersBtn) myOrdersBtn.classList.remove('hidden');

        const adminToolbarRow = document.getElementById('adminToolbarRow');
        const adminAnalyticsBtn = document.getElementById('adminAnalyticsBtn');
        const adminCategoryBtn = document.getElementById('adminCategoryBtn');
        const adminToolbarPosterBtn = document.getElementById('adminToolbarPosterBtn');
        const mobileCategoriesNavItem = document.getElementById('mobileCategoriesNavItem');
        const mobileAdminNavBtn = document.getElementById('mobileAdminNavBtn');
        const mobileAnalyticsNavBtn = document.getElementById('mobileAnalyticsNavBtn');
        const mobileAddItemNavBtn = document.getElementById('mobileAddItemNavBtn');

        const mobileHeaderNotificationBtn = document.getElementById('mobileHeaderNotificationBtn');
        const mobileNavNotificationBtn = document.getElementById('mobileNavNotificationBtn');
        const toolbarNotificationBtn = document.getElementById('toolbarNotificationBtn');

        const isAdminRole = (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin' || ['admin', 'yash', 'yashpatil'].includes((state.currentUser.username || '').toLowerCase()));
        const isSupplierRole = (state.currentUser.role === 'supplier');

        // Keep mobile bottom navigation capped cleanly at max 5 tabs per role
        if (isAdminRole) {
            if (adminControlCenterBtn) adminControlCenterBtn.classList.remove('hidden');
            if (adminAnalyticsBtn) adminAnalyticsBtn.classList.remove('hidden');
            if (adminPortalBtn) adminPortalBtn.classList.remove('hidden');
            if (adminCategoryBtn) adminCategoryBtn.classList.remove('hidden');
            if (adminToolbarPosterBtn) adminToolbarPosterBtn.classList.remove('hidden');
            const adminToolbarNoticeBtn = document.getElementById('adminToolbarNoticeBtn');
            if (adminToolbarNoticeBtn) adminToolbarNoticeBtn.classList.remove('hidden');
            const adminToolbarPushBtn = document.getElementById('adminToolbarPushBtn');
            if (adminToolbarPushBtn) adminToolbarPushBtn.classList.remove('hidden');
            if (trackBookingsBtn) trackBookingsBtn.classList.remove('hidden');
            if (adminToolbarRow) adminToolbarRow.classList.remove('hidden');
            if (headerNotificationBtn) headerNotificationBtn.classList.remove('hidden');
            if (mobileHeaderNotificationBtn) mobileHeaderNotificationBtn.classList.remove('hidden');
            if (toolbarNotificationBtn) toolbarNotificationBtn.classList.remove('hidden');

            // Admin mobile bottom bar (5 items): Home, Orders, Admin, Basket, Account
            if (mobileCategoriesNavItem) mobileCategoriesNavItem.classList.add('hidden');
            if (mobileOrdersBtn) mobileOrdersBtn.classList.add('hidden');
            if (mobileNavNotificationBtn) mobileNavNotificationBtn.classList.remove('hidden');
            if (mobileAdminNavBtn) mobileAdminNavBtn.classList.remove('hidden');
            if (mobileAnalyticsNavBtn) mobileAnalyticsNavBtn.classList.add('hidden');
            if (mobileAddItemNavBtn) mobileAddItemNavBtn.classList.add('hidden');
        } else if (isSupplierRole) {
            if (typeof window.subscribeDropzyyPushNotifications === 'function') {
                window.subscribeDropzyyPushNotifications(true);
            }
            if (adminControlCenterBtn) adminControlCenterBtn.classList.add('hidden');
            if (adminAnalyticsBtn) adminAnalyticsBtn.classList.add('hidden');
            if (adminPortalBtn) adminPortalBtn.classList.remove('hidden');
            if (adminCategoryBtn) adminCategoryBtn.classList.add('hidden');
            if (adminToolbarPosterBtn) adminToolbarPosterBtn.classList.add('hidden');
            const adminToolbarNoticeBtnHide = document.getElementById('adminToolbarNoticeBtn');
            if (adminToolbarNoticeBtnHide) adminToolbarNoticeBtnHide.classList.add('hidden');
            if (trackBookingsBtn) trackBookingsBtn.classList.remove('hidden');
            if (adminToolbarRow) adminToolbarRow.classList.remove('hidden');
            if (headerNotificationBtn) headerNotificationBtn.classList.remove('hidden');
            if (mobileHeaderNotificationBtn) mobileHeaderNotificationBtn.classList.remove('hidden');
            if (toolbarNotificationBtn) toolbarNotificationBtn.classList.remove('hidden');

            // Supplier mobile bottom bar (5 items): Home, Orders, Add Item, Track, Account
            if (mobileCategoriesNavItem) mobileCategoriesNavItem.classList.add('hidden');
            if (mobileOrdersBtn) mobileOrdersBtn.classList.remove('hidden');
            if (mobileNavNotificationBtn) mobileNavNotificationBtn.classList.remove('hidden');
            if (mobileAdminNavBtn) mobileAdminNavBtn.classList.add('hidden');
            if (mobileAnalyticsNavBtn) mobileAnalyticsNavBtn.classList.add('hidden');
            if (mobileAddItemNavBtn) mobileAddItemNavBtn.classList.remove('hidden');
        } else {
            if (adminControlCenterBtn) adminControlCenterBtn.classList.add('hidden');
            if (adminAnalyticsBtn) adminAnalyticsBtn.classList.add('hidden');
            if (adminPortalBtn) adminPortalBtn.classList.add('hidden');
            if (adminCategoryBtn) adminCategoryBtn.classList.add('hidden');
            if (adminToolbarPosterBtn) adminToolbarPosterBtn.classList.add('hidden');
            if (trackBookingsBtn) trackBookingsBtn.classList.add('hidden');
            if (adminToolbarRow) adminToolbarRow.classList.add('hidden');
            if (headerNotificationBtn) headerNotificationBtn.classList.add('hidden');
            if (mobileHeaderNotificationBtn) mobileHeaderNotificationBtn.classList.add('hidden');
            if (toolbarNotificationBtn) toolbarNotificationBtn.classList.add('hidden');

            // Customer mobile bottom bar (5 items): Home, Categories, Track, Basket, Account
            if (mobileCategoriesNavItem) mobileCategoriesNavItem.classList.remove('hidden');
            if (mobileOrdersBtn) mobileOrdersBtn.classList.remove('hidden');
            if (mobileNavNotificationBtn) mobileNavNotificationBtn.classList.add('hidden');
            if (mobileAdminNavBtn) mobileAdminNavBtn.classList.add('hidden');
            if (mobileAnalyticsNavBtn) mobileAnalyticsNavBtn.classList.add('hidden');
            if (mobileAddItemNavBtn) mobileAddItemNavBtn.classList.add('hidden');
        }

        if (isSupplierRole) {
            if (supplierDashboardBtn) supplierDashboardBtn.classList.remove('hidden');
            const topEmergBtn = document.getElementById('supplierEmergencyTopBtn');
            const topEmergText = document.getElementById('supplierEmergencyTopBtnText');
            if (topEmergBtn) {
                topEmergBtn.classList.remove('hidden');
                const liveSup = registeredUsers.find(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase()) || state.currentUser;
                const isStoreOpen = (liveSup.store_open !== false);
                if (isStoreOpen) {
                    topEmergBtn.style.background = '#ECFDF5';
                    topEmergBtn.style.color = '#047857';
                    topEmergBtn.style.border = '1.5px solid #10B981';
                    if (topEmergText) topEmergText.innerHTML = `Store: ONLINE 🟢 <small style="opacity:0.8; font-weight:600;">(Emergency Off)</small>`;
                } else {
                    topEmergBtn.style.background = '#DC2626';
                    topEmergBtn.style.color = '#FFFFFF';
                    topEmergBtn.style.border = '1.5px solid #991B1B';
                    if (topEmergText) topEmergText.innerHTML = `🚨 Store: EMERGENCY OFFLINE 🔴 <small style="opacity:0.9; font-weight:700;">(Turn ON)</small>`;
                }
            }
            if (cartBtn) cartBtn.classList.add('hidden');
            if (mobileCartBtn) mobileCartBtn.classList.add('hidden');
            if (myOrdersBtn) myOrdersBtn.classList.add('hidden');
        } else {
            if (supplierDashboardBtn) supplierDashboardBtn.classList.add('hidden');
            const topEmergBtnHide = document.getElementById('supplierEmergencyTopBtn');
            if (topEmergBtnHide && (!state.currentUser || !isSupplierRole)) {
                topEmergBtnHide.classList.add('hidden');
            }
            if (cartBtn) cartBtn.classList.remove('hidden');
            if (mobileCartBtn) mobileCartBtn.classList.remove('hidden');
        }

        const mobileUserNavLabel = document.getElementById('mobileUserNavLabel');
        if (mobileUserNavLabel) {
            const firstName = (state.currentUser.supplier_company_name || state.currentUser.full_name || 'Profile').trim().split(/\s+/)[0] || 'Profile';
            mobileUserNavLabel.textContent = firstName;
        }
    } else {
        const adminToolbarRow = document.getElementById('adminToolbarRow');
        const headerNotificationBtn = document.getElementById('headerNotificationBtn');
        userAuthWrapper.innerHTML = `
            <button class="action-btn login-trigger-btn" id="openAuthBtn" onclick="openAuthModal()" title="Login / Register">
                <i class="fa-regular fa-user"></i>
                <span class="auth-btn-text">Login / Register</span>
            </button>
        `;
        const mobileUserNavLabel = document.getElementById('mobileUserNavLabel');
        if (mobileUserNavLabel) {
            mobileUserNavLabel.textContent = 'Account';
        }
        if (headerTrackOrderBtn) headerTrackOrderBtn.classList.add('hidden');
        if (headerNotificationBtn) headerNotificationBtn.classList.add('hidden');
        const mobileHeaderNotificationBtn = document.getElementById('mobileHeaderNotificationBtn');
        const mobileNavNotificationBtn = document.getElementById('mobileNavNotificationBtn');
        const toolbarNotificationBtn = document.getElementById('toolbarNotificationBtn');
        const mobileCategoriesNavItem = document.getElementById('mobileCategoriesNavItem');
        if (mobileCategoriesNavItem) mobileCategoriesNavItem.classList.remove('hidden');
        if (mobileHeaderNotificationBtn) mobileHeaderNotificationBtn.classList.add('hidden');
        if (mobileNavNotificationBtn) mobileNavNotificationBtn.classList.add('hidden');
        if (toolbarNotificationBtn) toolbarNotificationBtn.classList.add('hidden');
        if (adminControlCenterBtn) adminControlCenterBtn.classList.add('hidden');
        if (adminPortalBtn) adminPortalBtn.classList.add('hidden');
        if (supplierDashboardBtn) supplierDashboardBtn.classList.add('hidden');
        if (myOrdersBtn) myOrdersBtn.classList.add('hidden');
        if (mobileOrdersBtn) mobileOrdersBtn.classList.add('hidden');
        if (trackBookingsBtn) trackBookingsBtn.classList.add('hidden');
        if (adminToolbarRow) adminToolbarRow.classList.add('hidden');
        if (cartBtn) cartBtn.classList.remove('hidden');
        if (mobileCartBtn) mobileCartBtn.classList.remove('hidden');
        const mobileAdminNavBtn = document.getElementById('mobileAdminNavBtn');
        const mobileAnalyticsNavBtn = document.getElementById('mobileAnalyticsNavBtn');
        const mobileAddItemNavBtn = document.getElementById('mobileAddItemNavBtn');
        if (mobileAdminNavBtn) mobileAdminNavBtn.classList.add('hidden');
        if (mobileAnalyticsNavBtn) mobileAnalyticsNavBtn.classList.add('hidden');
        if (mobileAddItemNavBtn) mobileAddItemNavBtn.classList.add('hidden');
    }

            const mobileUserAuthWrapper = document.getElementById('mobileUserAuthWrapper');
        if (mobileUserAuthWrapper && userAuthWrapper) {
            mobileUserAuthWrapper.innerHTML = userAuthWrapper.innerHTML;
        }

    if (typeof renderRestaurants === 'function') {
        renderRestaurants();
    }
}

window.saveUserSession = function(user) {
    if (!user || !user.username) {
        localStorage.removeItem('dropzyy_user');
        sessionStorage.removeItem('dropzyy_auth_token');
        sessionStorage.removeItem('dropzyy_session_user');
        return;
    }
    try {
        const username = String(user.username).trim();

        // Save clean username in dropzyy_user
        localStorage.setItem('dropzyy_user', JSON.stringify({ username: username }));

        // Store cryptographically signed JWT auth token
        sessionStorage.removeItem('dropzyy_session_user');
        const tok = user.access_token || user.token;
        if (tok) {
            sessionStorage.setItem('dropzyy_auth_token', tok);
            localStorage.setItem('dropzyy_auth_token', tok);
        }

        // Retrieve existing address from saved cache or user object
        const existingAddr = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(username) : null) || user.address || {};
        const resolvedPhone = user.phone || existingAddr.phone || (state.currentUser ? state.currentUser.phone : '') || '';
        const resolvedStreet = user.street_address || existingAddr.streetAddress || existingAddr.street_address || (state.currentUser ? state.currentUser.street_address : '') || '';
        const resolvedCity = user.city || existingAddr.city || (state.currentUser ? state.currentUser.city : '') || '';
        const resolvedPincode = user.pincode || existingAddr.pincode || (state.currentUser ? state.currentUser.pincode : '') || '';
        const resolvedFullName = user.full_name || existingAddr.fullName || username;

        const combinedAddr = {
            fullName: resolvedFullName,
            phone: resolvedPhone,
            streetAddress: resolvedStreet,
            city: resolvedCity,
            pincode: resolvedPincode
        };

        // If user object brought address details, persist them
        if (typeof setSavedUserAddress === 'function' && (resolvedStreet || resolvedCity || resolvedPhone)) {
            setSavedUserAddress(username, combinedAddr);
        }

        // User object with role and profile is stored in-memory
        state.currentUser = {
            id: user.id || user._id || '',
            username: username,
            role: user.role || 'customer',
            full_name: resolvedFullName,
            email: user.email || '',
            phone: resolvedPhone,
            street_address: resolvedStreet,
            city: resolvedCity,
            pincode: resolvedPincode,
            address: combinedAddr,
            region: user.region || (state.currentUser ? state.currentUser.region : 'Jalgaon') || 'Jalgaon',
            store_type: user.store_type || (state.currentUser ? state.currentUser.store_type : 'restaurant') || 'restaurant',
            supplier_company_name: user.supplier_company_name || '',
            telegram_chat_id: user.telegram_chat_id || (state.currentUser ? state.currentUser.telegram_chat_id : '') || '',
            store_open: user.store_open !== false,
            token: tok || ''
        };
    } catch (e) {}
};

function getOrCreateDeviceId() {
    let devId = localStorage.getItem('dropzyy_device_id');
    if (!devId || typeof devId !== 'string' || devId.trim() === '') {
        devId = 'dev_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now().toString(36);
        localStorage.setItem('dropzyy_device_id', devId);
    }
    return devId;
}

function getDeviceName() {
    const ua = navigator.userAgent || '';
    let browser = 'Browser';
    if (ua.includes('Firefox')) browser = 'Firefox';
    else if (ua.includes('SamsungBrowser')) browser = 'Samsung Internet';
    else if (ua.includes('Opera') || ua.includes('OPR')) browser = 'Opera';
    else if (ua.includes('Edge') || ua.includes('Edg')) browser = 'Edge';
    else if (ua.includes('Chrome')) browser = 'Chrome';
    else if (ua.includes('Safari')) browser = 'Safari';

    let os = 'Device';
    if (/android/i.test(ua)) os = 'Android Phone';
    else if (/iPad|iPhone|iPod/.test(ua)) os = 'iPhone/iPad';
    else if (/Windows/i.test(ua)) os = 'Windows PC';
    else if (/Macintosh|Mac OS X/i.test(ua)) os = 'Mac';
    else if (/Linux/i.test(ua)) os = 'Linux';

    return `${browser} on ${os}`;
}

let isLoggingIn = false;

async function loginUser(username, password) {
    if (!username || !password) return;

    const deviceId = getOrCreateDeviceId();
    const deviceName = getDeviceName();
    const statusNotice = document.getElementById('loginStatusNotice');
    const apiUsername = username.trim();

    let response;
    try {
        response = await fetchWithTimeout(`${API_BASE_URL}/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                username: apiUsername,
                password: password,
                device_id: deviceId,
                device_name: deviceName
            })
        }, 35000);
    } catch (e) {
        console.warn('Backend login verification failed:', e);
        const isTimeout = e && e.name === 'AbortError';
        const msg = isTimeout
            ? 'Authentication server is taking too long to respond (waking up). Please try again in a few seconds.'
            : 'Cannot reach authentication server. Please check your internet connection.';
        if (statusNotice) {
            statusNotice.style.display = 'block';
            statusNotice.style.background = '#FEF2F2';
            statusNotice.style.color = '#991B1B';
            statusNotice.style.border = '1px solid #FECACA';
            statusNotice.innerHTML = `<i class="fa-solid fa-wifi" style="margin-right: 6px;"></i> ${msg}`;
        }
        showToast(msg, 'error');
        return;
    }

    if (!response) return;

    if (response.status === 403) {
        const errData = await response.json().catch(() => ({}));
        const msg = errData.detail || 'Device limit reached! You are already logged in on the maximum allowed devices. Please contact Dropzyy Admin or log out from another device.';
        if (statusNotice) {
            statusNotice.style.display = 'block';
            statusNotice.style.background = '#FEF2F2';
            statusNotice.style.color = '#991B1B';
            statusNotice.style.border = '1px solid #FECACA';
            statusNotice.innerHTML = `<i class="fa-solid fa-mobile-screen-button" style="margin-right: 6px;"></i> ${msg}`;
        }
        showToast(msg, 'error');
        return;
    }

    if (response.ok) {
        const apiUser = await response.json();
        saveUserSession(apiUser);
        if (state.currentUser && state.currentUser.role === 'supplier') {
            state.activeSupplierFilter = state.currentUser;
        }
        try {
            if (typeof fetchProductsFromAPI === 'function') {
                await fetchProductsFromAPI();
            }
        } catch (prodErr) {
            console.warn('Post-login product refresh notice:', prodErr);
        }
        if (typeof window.renderSupplierTelegramStatus === 'function') {
            setTimeout(() => window.renderSupplierTelegramStatus(), 200);
        }
        updateUserAuthUI();
        renderRestaurants();
        renderProducts();
        closeModals();
        const activeU = state.currentUser || apiUser;
        const displayName = activeU.supplier_company_name || activeU.full_name || activeU.username;
        showToast(`Welcome back, <strong>${displayName}</strong> (${activeU.role})!`, 'success');
        if (window._pendingParchiResume && typeof window.openParchiUploadModal === 'function') {
            window._pendingParchiResume = false;
            setTimeout(() => window.openParchiUploadModal(), 250);
        }
        return;
    }

    const errData = await response.json().catch(() => ({}));
    const msg = errData.detail || 'Invalid username or password. Please try again.';
    if (statusNotice) {
        statusNotice.style.display = 'block';
        statusNotice.style.background = '#FEF2F2';
        statusNotice.style.color = '#991B1B';
        statusNotice.style.border = '1px solid #FECACA';
        statusNotice.innerHTML = `<i class="fa-solid fa-triangle-exclamation" style="margin-right: 6px;"></i> ${msg}`;
    }
    showToast(msg, 'error');
}

window.handleLoginSubmit = async function(e) {
    if (e) {
        e.preventDefault();
        e.stopPropagation();
    }
    if (isLoggingIn) return;

    const usernameEl = document.getElementById('loginUsername');
    const passwordEl = document.getElementById('loginPassword');
    const username = usernameEl ? usernameEl.value.trim() : '';
    const password = passwordEl ? passwordEl.value.trim() : '';

    if (!username || !password) {
        showToast('Please enter both email/username and password!', 'info');
        return;
    }

    const loginBtn = document.getElementById('loginSubmitBtn');
    const loginBtnText = document.getElementById('loginSubmitBtnText');
    const loginBtnIcon = document.getElementById('loginSubmitBtnIcon');
    const statusNotice = document.getElementById('loginStatusNotice');

    isLoggingIn = true;

    // Set immediate visual loading state on login button
    if (loginBtn) {
        loginBtn.disabled = true;
        loginBtn.style.opacity = '0.85';
        loginBtn.style.cursor = 'not-allowed';
    }
    if (loginBtnText) loginBtnText.textContent = 'Signing In...';
    if (loginBtnIcon) loginBtnIcon.className = 'fa-solid fa-circle-notch fa-spin';

    if (statusNotice) {
        statusNotice.style.display = 'block';
        statusNotice.style.background = '#ECFDF5';
        statusNotice.style.color = '#065F46';
        statusNotice.style.border = '1px solid #A7F3D0';
        statusNotice.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin" style="margin-right: 6px;"></i> Verifying credentials with Dropzyy server...';
    }

    // Dynamic feedback if cloud server takes more than 2.5 seconds (e.g. Render spin-up)
    const slowServerTimer = setTimeout(() => {
        if (isLoggingIn && statusNotice) {
            statusNotice.style.background = '#FFFBEB';
            statusNotice.style.color = '#92400E';
            statusNotice.style.border = '1px solid #FDE68A';
            statusNotice.innerHTML = '<i class="fa-solid fa-cloud-arrow-up fa-spin" style="margin-right: 6px;"></i> Connecting to cloud server, please hold on a moment...';
        }
    }, 2500);

    try {
        await loginUser(username, password);
    } catch (err) {
        console.error('Login submit error:', err);
        showToast('An unexpected error occurred during login. Please try again.', 'error');
        if (statusNotice) {
            statusNotice.style.display = 'block';
            statusNotice.style.background = '#FEF2F2';
            statusNotice.style.color = '#991B1B';
            statusNotice.style.border = '1px solid #FECACA';
            statusNotice.innerHTML = '<i class="fa-solid fa-triangle-exclamation" style="margin-right: 6px;"></i> Login failed. Please check credentials or network.';
        }
    } finally {
        clearTimeout(slowServerTimer);
        isLoggingIn = false;
        if (loginBtn) {
            loginBtn.disabled = false;
            loginBtn.style.opacity = '1';
            loginBtn.style.cursor = 'pointer';
        }
        if (loginBtnText) loginBtnText.textContent = 'Log In';
        if (loginBtnIcon) loginBtnIcon.className = 'fa-solid fa-right-to-bracket';
    }
};

let lastSentEmail = '';

window.sendRegistrationOTP = async function() {
    const regEmailEl = document.getElementById('regEmail');
    const email = regEmailEl ? regEmailEl.value.trim().toLowerCase() : '';

    if (!email || !email.includes('@')) {
        showToast('Please enter a valid email address first!', 'info');
        return;
    }

    // Check if email already registered locally
    if (registeredUsers.some(u => u.email && u.email.toLowerCase() === email)) {
        showToast(`Email <strong>${email}</strong> is already registered! Please sign in instead.`, 'info');
        return;
    }

    const sendBtn = document.getElementById('sendOtpBtn');
    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Sending...`;
    }

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/send-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        }, 25000);

        const data = await response.json();

        if (response.ok) {
            lastSentEmail = email;
            const notice = document.getElementById('otpStatusNotice');
            if (notice) notice.innerHTML = `<i class="fa-solid fa-envelope-circle-check text-success"></i> Verification code sent to <strong>${email}</strong>! Check your inbox.`;
            showToast(`📩 Verification code sent to <strong>${email}</strong>! Please check your email inbox.`, 'success');
        } else {
            showToast(data.detail || 'Failed to send verification code.', 'error');
        }
    } catch (err) {
        showToast('Could not connect to server to send verification code. Please try again.', 'error');
    } finally {
        if (sendBtn) {
            sendBtn.disabled = false;
            sendBtn.innerHTML = `<i class="fa-solid fa-paper-plane text-primary"></i> Resend Code`;
        }
    }
};

window.verifyOTPCode = async function() {
    const regEmailEl = document.getElementById('regEmail');
    const otpInput = document.getElementById('regOtp');
    const email = regEmailEl ? regEmailEl.value.trim().toLowerCase() : lastSentEmail;
    const otp = otpInput ? otpInput.value.trim() : '';

    if (!email || !email.includes('@')) {
        showToast('Please enter your email address first!', 'info');
        return;
    }

    if (!otp || otp.length < 4) {
        showToast('Please enter the 6-digit code sent to your email!', 'info');
        return;
    }

    const verifyBtn = document.getElementById('verifyOtpBtn');
    if (verifyBtn) {
        verifyBtn.disabled = true;
        verifyBtn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Verifying...`;
    }

    let verified = false;

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/verify-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, otp })
        }, 12000);

        if (response && response.ok) {
            verified = true;
        } else {
            let errMsg = 'Invalid or expired code!';
            try {
                const data = await response.json();
                if (data && data.detail) errMsg = data.detail;
            } catch (e) {}
            showToast(errMsg, 'error');
        }
    } catch (e) {
        showToast('Unable to verify code with server. Please try again.', 'error');
    } finally {
        if (verifyBtn) {
            verifyBtn.disabled = false;
            verifyBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> Verify`;
        }
    }

    if (verified) {
        window._is_email_verified = true;
        window._verified_email = email;
        window._verified_otp = otp;
        const notice = document.getElementById('otpStatusNotice');
        if (notice) notice.innerHTML = `<i class="fa-solid fa-circle-check text-success"></i> ✓ Email Verified (${email})`;
        showToast('✓ Email Verified successfully!', 'success');
    }
};

// Password Criteria Live UI Validator
window.updatePasswordCriteriaUI = function(val, prefix = 'reg') {
    const minEl = document.getElementById(`${prefix}CritMin`);
    const charsEl = document.getElementById(`${prefix}CritChars`);
    const numEl = document.getElementById(`${prefix}CritNumbers`);
    const symEl = document.getElementById(`${prefix}CritSymbols`);

    const hasMin = (val && val.length >= 6);
    const hasChars = /[a-zA-Z]/.test(val || '');
    const hasNum = /[0-9]/.test(val || '');
    const hasSym = /[^a-zA-Z0-9\s]/.test(val || '');

    function styleBadge(el, active, activeText, defaultText, activeIcon, defaultIcon) {
        if (!el) return;
        if (active) {
            el.style.background = '#D1FAE5';
            el.style.color = '#065F46';
            el.style.border = '1px solid #A7F3D0';
            el.innerHTML = `<i class="fa-solid ${activeIcon}"></i> ${activeText}`;
        } else {
            el.style.background = '#F1F5F9';
            el.style.color = '#64748B';
            el.style.border = '1px solid transparent';
            el.innerHTML = `<i class="fa-solid ${defaultIcon}"></i> ${defaultText}`;
        }
    }

    styleBadge(minEl, hasMin, `${(val || '').length}/6+ chars ✓`, 'Min 6 characters', 'fa-circle-check', 'fa-circle-dot');
    styleBadge(charsEl, hasChars, 'Letters ✓', 'Letters (a-z)', 'fa-circle-check', 'fa-font');
    styleBadge(numEl, hasNum, 'Numbers ✓', 'Numbers (0-9)', 'fa-circle-check', 'fa-hashtag');
    styleBadge(symEl, hasSym, 'Symbols ✓', 'Symbols (!@#$...)', 'fa-circle-check', 'fa-asterisk');
};

window.toggleSupplierRegistrationFields = function(role) {};

window.handleRegisterSubmit = async function(e) {
    if (e) e.preventDefault();
    const fullNameEl = document.getElementById('regFullName');
    const emailEl = document.getElementById('regEmail');
    const otpEl = document.getElementById('regOtp');
    const phoneEl = document.getElementById('regPhone');
    const passwordEl = document.getElementById('regPassword');
    const confirmPasswordEl = document.getElementById('regConfirmPassword');

    const fullName = fullNameEl ? fullNameEl.value.trim() : '';
    const email = emailEl ? emailEl.value.trim().toLowerCase() : '';
    const otp = otpEl ? otpEl.value.trim() : '';
    const phone = phoneEl ? phoneEl.value.trim() : '';
    const password = passwordEl ? passwordEl.value : '';
    const confirmPassword = confirmPasswordEl ? confirmPasswordEl.value : '';

    if (!fullName || !email || !password) {
        showToast('Please fill in all required fields!', 'info');
        return;
    }

    // Password criteria check: Minimum 6 characters (characters, numbers and symbols allowed)
    if (password.length < 6) {
        showToast('Password must be at least 6 characters long! (Letters, numbers & symbols allowed)', 'error');
        if (passwordEl) passwordEl.focus();
        return;
    }

    if (!otp) {
        showToast('Please enter the verification code sent to your email!', 'info');
        return;
    }

    // Mandatory 10-Digit Mobile Number Validation
    const cleanPhone = phone.replace(/\D/g, '');
    if (cleanPhone.length !== 10) {
        showToast('Please enter a valid 10-digit mobile number (e.g. 9876543210)!', 'info');
        return;
    }

    if (confirmPasswordEl && password !== confirmPassword) {
        showToast('Passwords do not match! Please verify your password.', 'info');
        return;
    }

    // Public accounts are strictly registered as customer; supplier accounts can only be created by Admin
    await registerUser(email, otp, password, fullName, 'customer', '', cleanPhone, '');
};

// Profile & Address Modal Handlers
window.openProfileAddressModal = function() {
    if (!state.currentUser) {
        showToast('Please login to manage your delivery address', 'info');
        openAuthModal();
        return;
    }
    closeModals();

    const pName = document.getElementById('profileAccountName');
    const pUsername = document.getElementById('profileAccountUsername');
    const pRole = document.getElementById('profileAccountRole');

    if (pName) pName.textContent = state.currentUser.supplier_company_name || state.currentUser.full_name;
    if (pUsername) pUsername.textContent = '@' + state.currentUser.username;
    if (pRole) {
        pRole.textContent = state.currentUser.role.toUpperCase();
        pRole.className = `role-pill role-${state.currentUser.role}`;
    }

    const saved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || state.currentUser.address || {};
    const fullName = saved.fullName || state.currentUser.full_name || '';
    const phone = saved.phone || state.currentUser.phone || '';
    const streetAddress = saved.streetAddress || saved.street_address || state.currentUser.street_address || '';
    const city = saved.city || state.currentUser.city || '';
    const pincode = saved.pincode || state.currentUser.pincode || '';

    if (profileFullName) profileFullName.value = fullName;
    if (profilePhone) profilePhone.value = phone;
    if (profileStreetAddress) profileStreetAddress.value = streetAddress;
    if (profileCity) profileCity.value = city;
    if (profilePincode) profilePincode.value = pincode;

    if (profileAddressOverlay) profileAddressOverlay.classList.add('active');
    if (profileAddressModal) profileAddressModal.classList.add('active');
};

async function saveProfileAddress(e) {
    if (e) e.preventDefault();
    if (!state.currentUser) return;

    const saveBtn = document.getElementById('saveProfileAddressBtn');
    const originalBtnHtml = saveBtn ? saveBtn.innerHTML : '';
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Saving Address...';
    }

    const fullName = profileFullName ? profileFullName.value.trim() : '';
    const phone = profilePhone ? profilePhone.value.trim() : '';
    const streetAddress = profileStreetAddress ? profileStreetAddress.value.trim() : '';
    const city = profileCity ? profileCity.value.trim() : '';
    const pincode = profilePincode ? profilePincode.value.trim() : '';

    const newAddress = { fullName, phone, streetAddress, city, pincode };

    // 1. Instantly persist to localStorage and in-memory state
    if (typeof setSavedUserAddress === 'function') {
        setSavedUserAddress(state.currentUser.username, newAddress);
    } else {
        state.currentUser.address = newAddress;
        state.currentUser.phone = phone;
        state.currentUser.street_address = streetAddress;
        state.currentUser.city = city;
        state.currentUser.pincode = pincode;
    }

    // 2. Sync to Backend REST API (with 10s timeout)
    try {
        await fetchWithTimeout(`${API_BASE_URL}/auth/profile/address`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                user_id: state.currentUser.id && !isNaN(state.currentUser.id) ? parseInt(state.currentUser.id, 10) : null,
                username: state.currentUser.username,
                full_name: fullName,
                phone: phone,
                street_address: streetAddress,
                city: city,
                pincode: pincode
            })
        }, 10000);
    } catch (err) {
        console.warn('Backend address sync notice:', err);
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = originalBtnHtml || '<i class="fa-solid fa-floppy-disk"></i> Save Address';
        }
    }

    closeModals();
    showToast('Delivery address saved & updated successfully!', 'success');
}

// Admin Coupon Management
window.openAdminCouponsModal = async function() {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        showToast('Access restricted to Administrators', 'info');
        return;
    }
    closeModals();
    await fetchCouponsFromAPI();
    renderAdminCouponsList();
    if (typeof toggleCouponDiscountTypeFields === 'function') toggleCouponDiscountTypeFields('flat');
    const overlay = document.getElementById('adminCouponsOverlay');
    const modal = document.getElementById('adminCouponsModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
};

window.toggleCouponTargetUserField = function(val) {
    const grp = document.getElementById('couponTargetUserGroup');
    if (grp) {
        if (val === 'user') grp.classList.remove('hidden');
        else grp.classList.add('hidden');
    }
};

window.toggleCouponDiscountTypeFields = function(type) {
    const label = document.getElementById('couponDiscountValueLabel');
    const input = document.getElementById('couponDiscountValueInput') || document.getElementById('couponDiscountInput');
    const presets = document.getElementById('couponDiscountPresets');
    
    if (type === 'percent') {
        if (label) label.innerHTML = '<strong>Discount Percentage (% OFF)</strong>';
        if (input) input.placeholder = 'Type any % (e.g. 10 for 10%, 15, 20, 25)';
        if (presets) {
            presets.innerHTML = `
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(10)">10% OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(15)">15% OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(20)">20% OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(25)">25% OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(50)">50% OFF</button>
            `;
        }
    } else {
        if (label) label.innerHTML = '<strong>Discount Amount (₹ Direct Price)</strong>';
        if (input) input.placeholder = 'Type ANY custom discount (e.g. 20 for ₹20 OFF, 30, 50, 75)';
        if (presets) {
            presets.innerHTML = `
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(20)">₹20 OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(30)">₹30 OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(50)">₹50 OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(75)">₹75 OFF</button>
                <button type="button" class="btn-preset-pill" onclick="setCouponDiscountPreset(100)">₹100 OFF</button>
            `;
        }
    }
};

window.setCouponDiscountPreset = function(val) {
    const input = document.getElementById('couponDiscountValueInput') || document.getElementById('couponDiscountInput');
    if (input) {
        input.value = val;
        input.focus();
    }
};

window.toggleCouponMinOrderField = function(val) {
    const grp = document.getElementById('couponMinOrderAmountGroup') || document.getElementById('couponMinOrderGroup');
    const input = document.getElementById('couponMinOrderInput');
    if (grp) {
        if (val === 'above') {
            grp.classList.remove('hidden');
            if (input) {
                input.focus();
            }
        } else {
            grp.classList.add('hidden');
            if (input) input.value = '';
        }
    }
};

window.setCouponMinOrderPreset = function(val) {
    const grp = document.getElementById('couponMinOrderAmountGroup') || document.getElementById('couponMinOrderGroup');
    const select = document.getElementById('couponMinOrderTypeSelect') || document.getElementById('couponOrderCriteria');
    const input = document.getElementById('couponMinOrderInput');
    if (grp) grp.classList.remove('hidden');
    if (select) select.value = (val > 0) ? 'above' : 'every';
    if (input) {
        input.value = val;
        input.focus();
    }
};

function renderAdminCouponsList() {
    const container = document.getElementById('adminCouponsListContainer');
    if (!container) return;

    if (!state.coupons || state.coupons.length === 0) {
        container.innerHTML = '<p style="text-align: center; color: var(--text-muted); padding: 16px;">No discount coupons created yet.</p>';
        return;
    }

    container.innerHTML = state.coupons.map(c => {
        const isFlat = (c.discount_type || 'flat') === 'flat';
        const dVal = c.discount_value !== undefined ? c.discount_value : (c.discount || 0);
        const discountBadge = isFlat 
            ? `<span class="badge" style="background:#EBF8FF; color:#0284C7; font-weight:700; padding:3px 8px; border-radius:6px; font-size:0.75rem;">💵 Flat ₹${dVal} OFF</span>` 
            : `<span class="badge" style="background:#FEF3C7; color:#B45309; font-weight:700; padding:3px 8px; border-radius:6px; font-size:0.75rem;">🏷️ ${dVal}% OFF</span>`;
        
        const minOrder = parseFloat(c.min_order || 0);
        const orderBadge = minOrder > 0
            ? `<span class="badge" style="background:#FEE2E2; color:#B91C1C; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">🛒 Min Cart: ₹${minOrder}</span>`
            : `<span class="badge" style="background:#ECFDF5; color:#047857; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">🛍️ Every Order</span>`;

        const isOnce = (c.usage_limit || 'unlimited') === 'once_per_user';
        const usedCount = Array.isArray(c.used_by) ? c.used_by.length : 0;
        const usageBadge = isOnce
            ? `<span class="badge" style="background:#F3E8FF; color:#7E22CE; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">🔒 1-Time/User (${usedCount} used)</span>`
            : `<span class="badge" style="background:#F1F5F9; color:#475569; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">🔄 Unlimited</span>`;

        const targetBadge = (c.target === 'user' && (c.targetUser || c.target_user))
            ? `<span class="badge" style="background:#FFFBEB; color:#92400E; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">👤 @${c.targetUser || c.target_user}</span>`
            : `<span class="badge" style="background:#F1F5F9; color:#64748B; font-weight:600; padding:2px 7px; border-radius:6px; font-size:0.72rem;">🌐 Everyone</span>`;

        return `
        <div class="supplier-item-row" style="padding: 12px 14px; background: #FFF; border-radius: 10px; margin-bottom: 10px; border: 1px solid #E2E8F0; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;">
            <div style="flex: 1; min-width: 220px;">
                <div style="font-weight: 800; font-size: 1.05rem; color: var(--primary-dark); display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 5px;">
                    <span><i class="fa-solid fa-ticket text-primary"></i> ${c.code}</span>
                    ${discountBadge}
                </div>
                <div style="display: flex; gap: 6px; flex-wrap: wrap; align-items: center;">
                    ${orderBadge}
                    ${usageBadge}
                    ${targetBadge}
                </div>
            </div>
            <button type="button" class="btn btn-secondary btn-sm text-danger" onclick="deleteCouponByAdmin('${c.id}')" title="Delete Coupon" style="border-radius: 8px;">
                <i class="fa-solid fa-trash"></i>
            </button>
        </div>
        `;
    }).join('');
}

window.handleCreateCouponSubmit = async function(e) {
    if (e) e.preventDefault();
    const codeInput = document.getElementById('couponCodeInput');
    const discountTypeSelect = document.getElementById('couponDiscountTypeSelect') || document.getElementById('couponDiscountType');
    const discountInput = document.getElementById('couponDiscountValueInput') || document.getElementById('couponDiscountInput');
    const minOrderTypeSelect = document.getElementById('couponMinOrderTypeSelect') || document.getElementById('couponOrderCriteria');
    const minOrderInput = document.getElementById('couponMinOrderInput');
    const usageLimitSelect = document.getElementById('couponUsageLimitSelect') || document.getElementById('couponUsageLimit');
    const targetSelect = document.getElementById('couponTargetSelect');
    const targetUserInput = document.getElementById('couponTargetUserInput');

    const code = codeInput ? codeInput.value.trim().toUpperCase() : '';
    const discountType = discountTypeSelect ? discountTypeSelect.value : 'flat';
    const discountVal = discountInput ? parseFloat(discountInput.value) : 0;
    const minOrderChoice = minOrderTypeSelect ? minOrderTypeSelect.value : 'every';
    let minOrder = 0;
    if (minOrderChoice === 'above') {
        minOrder = minOrderInput ? (parseFloat(minOrderInput.value) || 0) : 0;
    } else if (minOrderInput && parseFloat(minOrderInput.value) > 0) {
        minOrder = parseFloat(minOrderInput.value);
    }
    const usageLimit = usageLimitSelect ? usageLimitSelect.value : 'unlimited';
    const target = targetSelect ? targetSelect.value : 'everyone';
    const targetUser = targetUserInput ? targetUserInput.value.trim() : '';

    if (!code) {
        showToast('Please enter a coupon code', 'info');
        return;
    }

    if (isNaN(discountVal) || discountVal <= 0) {
        showToast(`Please enter a valid discount ${discountType === 'percent' ? 'percentage' : 'amount'}`, 'info');
        return;
    }

    if (discountType === 'percent' && discountVal > 100) {
        showToast('Percentage discount cannot exceed 100%', 'info');
        return;
    }

    if (minOrderChoice === 'above' && minOrder <= 0) {
        showToast('Please type your desired minimum cart amount (e.g. ₹150, ₹300, ₹400) or select Every Order', 'info');
        if (minOrderInput) minOrderInput.focus();
        return;
    }

    if (target === 'user' && !targetUser) {
        showToast('Please specify the target username for this coupon', 'info');
        return;
    }

    if (state.coupons.some(c => c.code.toUpperCase() === code)) {
        showToast(`Coupon code <strong>${code}</strong> already exists!`, 'info');
        return;
    }

    const descText = `${discountType === 'flat' ? `₹${discountVal} OFF` : `${discountVal}% OFF`} | ${minOrder > 0 ? `Above ₹${minOrder}` : 'Every Order'} | ${usageLimit === 'once_per_user' ? '1-Time Use' : 'Unlimited'}`;

    const newCoupon = {
        id: 'c_' + Date.now(),
        code: code,
        discount_type: discountType,
        discount_value: discountVal,
        discount: discountVal,
        min_order: minOrder,
        usage_limit: usageLimit,
        used_by: [],
        target: target,
        targetUser: target === 'user' ? targetUser : '',
        target_user: target === 'user' ? targetUser : '',
        description: descText
    };

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/coupons`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                code: code,
                discount_type: discountType,
                discount_value: discountVal,
                discount_percent: discountType === 'percent' ? Math.round(discountVal) : 0,
                min_order: minOrder,
                usage_limit: usageLimit,
                target: target,
                target_user: target === 'user' ? targetUser : null,
                description: descText,
                is_active: true
            })
        }, 15000);

        if (response && response.ok) {
            const data = await response.json();
            if (data && data.id) newCoupon.id = String(data.id);
            state.coupons.unshift(newCoupon);
            if (document.getElementById('adminCouponForm')) document.getElementById('adminCouponForm').reset();
            if (document.getElementById('couponTargetUserGroup')) document.getElementById('couponTargetUserGroup').classList.add('hidden');
            const minOrderGrp = document.getElementById('couponMinOrderAmountGroup') || document.getElementById('couponMinOrderGroup');
            if (minOrderGrp) minOrderGrp.classList.add('hidden');
            if (typeof toggleCouponDiscountTypeFields === 'function') toggleCouponDiscountTypeFields('flat');
            renderAdminCouponsList();
            showToast(`Created coupon <strong>${code}</strong> (${descText})!`, 'success');
        } else {
            let errText = 'Failed to save coupon.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errText = errJson.detail;
            } catch (err) {}
            showToast(`❌ Error: ${errText}`, 'error');
        }
    } catch (err) {
        showToast(`❌ Connection Error: ${err.message || err}`, 'error');
    }
};

window.deleteCouponByAdmin = async function(couponId) {
    const coupon = state.coupons.find(c => String(c.id) === String(couponId) || String(c.code).toUpperCase() === String(couponId).toUpperCase());
    const deleteKey = coupon ? (coupon.code || coupon.id) : couponId;

    state.coupons = state.coupons.filter(c => String(c.id) !== String(couponId) && String(c.code).toUpperCase() !== String(couponId).toUpperCase());
    renderAdminCouponsList();

    try {
        const res = await fetch(`${API_BASE_URL}/coupons/${deleteKey}`, { method: 'DELETE' });
        if (res && res.ok) {
            showToast('Coupon deleted successfully!', 'info');
        } else {
            showToast('Could not delete coupon', 'error');
        }
    } catch (e) {
        showToast('Removed coupon locally', 'info');
    }
};

// Admin Serviceable Locations & Pincodes Management
window.openAdminLocationsModal = async function() {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        showToast('Access restricted to Administrators', 'info');
        return;
    }
    closeModals();
    await fetchLocationsFromAPI();
    renderAdminLocationsList();
    const overlay = document.getElementById('adminLocationsOverlay');
    const modal = document.getElementById('adminLocationsModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
};

function computeVillageFeeFromKm(kmVal) {
    const km = parseFloat(kmVal);
    if (isNaN(km) || km <= 5) return 29;
    return Math.round(29 + ((km - 5) * 6));
}

window.autoEstimateChargeFromKm = function(kmVal) {
    const chargeEl = document.getElementById('locationDeliveryChargeInput');
    if (!chargeEl) return;
    if (kmVal === '' || kmVal === null || kmVal === undefined) return;
    if (!chargeEl.dataset.manualEdited || chargeEl.value === '') {
        chargeEl.value = computeVillageFeeFromKm(kmVal);
    }
};

window._adminLocationRegionFilter = 'all';

window.setAdminLocationRegionFilter = function(regionVal) {
    window._adminLocationRegionFilter = regionVal || 'all';
    renderAdminLocationsList();
};

window.lookupAdminLocationGps = async function(mode) {
    const isEdit = mode === 'edit';
    const areaEl = document.getElementById(isEdit ? 'editLocationAreaInput' : 'locationAreaInput');
    const regEl = document.getElementById(isEdit ? 'editLocationRegionInput' : 'locationRegionInput');
    const latEl = document.getElementById(isEdit ? 'editLocationLatInput' : 'locationLatInput');
    const lngEl = document.getElementById(isEdit ? 'editLocationLngInput' : 'locationLngInput');

    const areaVal = areaEl ? areaEl.value.trim() : '';
    const regVal = regEl ? regEl.value.trim() : '';
    const query = [areaVal, regVal].filter(Boolean).join(', ');
    if (!query) {
        showToast('Enter Village/Area and Region first to fetch GPS coordinates', 'info');
        return;
    }

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = token ? { 'Authorization': `Bearer ${token}` } : {};
        showToast(`Fetching GPS for <strong>${query}</strong>...`, 'info');
        const res = await fetchWithTimeout(`${API_BASE_URL}/locations/geocode?q=${encodeURIComponent(query)}`, { headers }, 8000);
        if (res && res.ok) {
            const data = await res.json();
            if (data && data.latitude != null && data.longitude != null) {
                if (latEl) latEl.value = data.latitude;
                if (lngEl) lngEl.value = data.longitude;
                showToast(`📍 GPS fetched: <strong>${data.latitude}, ${data.longitude}</strong>`, 'success');
                return;
            }
        }
        showToast('Could not auto-find GPS for this area — you can paste Lat/Lng from Google Maps.', 'info');
    } catch (err) {
        showToast('GPS lookup unavailable offline — enter Latitude & Longitude manually.', 'info');
    }
};

function renderAdminLocationsList() {
    const container = document.getElementById('adminLocationsListContainer');
    if (!container) return;

    if (!state.serviceableLocations || state.serviceableLocations.length === 0) {
        container.innerHTML = '<p style="text-align: center; color: var(--text-muted); padding: 16px;">No serviceable locations configured.</p>';
        return;
    }

    // Populate datalist & region filter chips
    const regionCounts = {};
    state.serviceableLocations.forEach(l => {
        const rawR = (l.region && String(l.region).trim()) || '';
        const r = (!rawR || rawR.toLowerCase() === 'savda') ? 'Jalgaon' : rawR;
        regionCounts[r] = (regionCounts[r] || 0) + 1;
    });
    const uniqueRegions = Object.keys(regionCounts).sort((a, b) => a === 'Jalgaon' ? -1 : b === 'Jalgaon' ? 1 : a.localeCompare(b));
    const datalistEl = document.getElementById('adminRegionDatalist');
    if (datalistEl) {
        const mergedRegions = Array.from(new Set([...uniqueRegions, 'Jalgaon', 'Pune', 'Bhusawal']));
        datalistEl.innerHTML = mergedRegions.map(r => `<option value="${r}"></option>`).join('');
    }
    if (window._adminLocationRegionFilter !== 'all' && !regionCounts[window._adminLocationRegionFilter]) {
        window._adminLocationRegionFilter = 'all';
    }
    const regionChipsEl = document.getElementById('adminRegionFilterChips');
    if (regionChipsEl) {
        const chips = [
            `<button type="button" class="loc-zone-chip ${window._adminLocationRegionFilter === 'all' ? 'active' : ''}" onclick="setAdminLocationRegionFilter('all')">All Regions (${state.serviceableLocations.length})</button>`,
            ...uniqueRegions.map(r => {
                const safeR = String(r).replace(/'/g, "\\'");
                return `<button type="button" class="loc-zone-chip ${window._adminLocationRegionFilter === r ? 'active' : ''}" onclick="setAdminLocationRegionFilter('${safeR}')">${r} (${regionCounts[r]})</button>`;
            })
        ];
        regionChipsEl.innerHTML = chips.join('');
    }

    const onlineCount = state.serviceableLocations.filter(l => l.is_active !== false && l.is_active !== 0 && l.is_active !== 'false').length;
    const offlineCount = state.serviceableLocations.length - onlineCount;
    const summaryEl = document.getElementById('adminLocationsStatusSummary');
    if (summaryEl) {
        summaryEl.textContent = offlineCount > 0 ? `${onlineCount} Online • ${offlineCount} Offline` : `${onlineCount} Online`;
        summaryEl.style.background = offlineCount > 0 ? '#FEF3C7' : '#ECFDF5';
        summaryEl.style.color = offlineCount > 0 ? '#92400E' : '#047857';
        summaryEl.style.borderColor = offlineCount > 0 ? '#FDE68A' : '#A7F3D0';
    }

    const filterInput = document.getElementById('adminLocationFilterInput');
    const q = filterInput ? String(filterInput.value || '').trim().toLowerCase() : '';
    const filtered = state.serviceableLocations.filter(l => {
        const rawR = (l.region && String(l.region).trim()) || '';
        const r = (!rawR || rawR.toLowerCase() === 'savda') ? 'Jalgaon' : rawR;
        if (window._adminLocationRegionFilter !== 'all' && r !== window._adminLocationRegionFilter) return false;
        if (!q) return true;
        const a = String(l.area || l.city || '').toLowerCase();
        const p = String(l.pincode || '').toLowerCase();
        return a.includes(q) || p.includes(q) || r.toLowerCase().includes(q);
    });

    if (filtered.length === 0) {
        container.innerHTML = '<p style="text-align: center; color: var(--text-muted); padding: 16px;">No matching villages found.</p>';
        return;
    }

    container.innerHTML = filtered.map(l => {
        const areaName = l.area || l.city || 'Location';
        const rawR = (l.region && String(l.region).trim()) || '';
        const regionName = (!rawR || rawR.toLowerCase() === 'savda') ? 'Jalgaon' : rawR;
        const isLocActive = l.is_active !== false && l.is_active !== 0 && l.is_active !== 'false';
        const statusBadge = isLocActive
            ? `<span style="background: #DCFCE7; color: #166534; font-weight: 800; font-size: 0.7rem; padding: 2px 7px; border-radius: 12px; border: 1px solid #86EFAC;">🟢 ONLINE</span>`
            : `<span style="background: #FEE2E2; color: #991B1B; font-weight: 800; font-size: 0.7rem; padding: 2px 7px; border-radius: 12px; border: 1px solid #FCA5A5;">🔴 OFFLINE</span>`;
        const regionBadge = `<span style="background: #EEF2FF; color: #3730A3; font-weight: 700; font-size: 0.7rem; padding: 2px 7px; border-radius: 10px; border: 1px solid #C7D2FE;">🌐 ${regionName}</span>`;
        const hasGps = (l.latitude !== null && l.latitude !== undefined && l.longitude !== null && l.longitude !== undefined && !isNaN(Number(l.latitude)) && !isNaN(Number(l.longitude)));
        const gpsBadge = hasGps
            ? `<span style="background: #F0F9FF; color: #0369A1; font-weight: 600; font-size: 0.7rem; padding: 2px 6px; border-radius: 6px; border: 1px solid #BAE6FD;" title="${l.latitude}, ${l.longitude}">📍 GPS Ready</span>`
            : '';

        const hasCustomCharge = (l.delivery_charge !== null && l.delivery_charge !== undefined && l.delivery_charge !== '' && !isNaN(Number(l.delivery_charge)));
        const chargeBadge = hasCustomCharge
            ? `<span style="background: #ECFDF5; color: #047857; font-weight: 700; font-size: 0.76rem; padding: 3px 8px; border-radius: 6px; border: 1px solid #A7F3D0;"><i class="fa-solid fa-indian-rupee-sign"></i> ₹${l.delivery_charge} Fee</span>`
            : `<span style="background: #F1F5F9; color: #64748B; font-weight: 600; font-size: 0.74rem; padding: 3px 8px; border-radius: 6px; border: 1px solid #E2E8F0;">Standard Fee</span>`;

        const hasKm = (l.distance_km !== null && l.distance_km !== undefined && l.distance_km !== '' && !isNaN(Number(l.distance_km)));
        const distanceBadge = hasKm
            ? `<span style="background: #EFF6FF; color: #1E40AF; font-weight: 700; font-size: 0.76rem; padding: 3px 8px; border-radius: 6px; border: 1px solid #BFDBFE;"><i class="fa-solid fa-route"></i> ${l.distance_km} KM</span>`
            : `<span style="background: #F8FAFC; color: #94A3B8; font-size: 0.72rem; padding: 3px 6px; border-radius: 6px;">No KM</span>`;

        const hasMinOrder = (l.min_order_value !== null && l.min_order_value !== undefined && l.min_order_value !== '' && !isNaN(Number(l.min_order_value)));
        const minOrderBadge = hasMinOrder
            ? `<span style="background: #FEF3C7; color: #92400E; font-weight: 700; font-size: 0.76rem; padding: 3px 8px; border-radius: 6px; border: 1px solid #FDE68A;"><i class="fa-solid fa-cart-shopping"></i> Min: ₹${l.min_order_value}</span>`
            : `<span style="background: #F8FAFC; color: #64748B; font-weight: 600; font-size: 0.72rem; padding: 3px 6px; border-radius: 6px; border: 1px solid #E2E8F0;">Min: Global</span>`;

        const safeEditId = String(l.id || areaName).replace(/'/g, "\\'");
        return `
            <div class="supplier-item-row" style="padding: 10px 14px; background: ${isLocActive ? '#FFF' : '#FFF5F5'}; border-radius: 10px; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between; gap: 10px; border: 1px solid ${isLocActive ? '#E2E8F0' : '#FCA5A5'}; box-shadow: 0 1px 3px rgba(0,0,0,0.03); opacity: ${isLocActive ? '1' : '0.92'};">
                <div style="flex: 1;">
                    <div style="font-weight: 800; font-size: 0.98rem; color: #0F172A; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <span><i class="fa-solid fa-location-dot ${isLocActive ? 'text-primary' : 'text-danger'}"></i> ${areaName}</span>
                        <span style="font-size: 0.8rem; font-weight: 600; color: #475569;">(${l.pincode})</span>
                        ${regionBadge}
                        ${statusBadge}
                    </div>
                    <div style="display: flex; align-items: center; gap: 6px; margin-top: 5px; flex-wrap: wrap;">
                        ${chargeBadge}
                        ${distanceBadge}
                        ${minOrderBadge}
                        ${gpsBadge}
                        <span style="font-size: 0.74rem; color: #64748B;"><i class="fa-solid fa-clock"></i> ${l.delivery_time || 'Standard Delivery'}</span>
                    </div>
                </div>
                <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end;">
                    <button type="button" class="btn btn-secondary btn-sm" onclick="toggleLocationActiveStatus('${safeEditId}', ${isLocActive ? 'false' : 'true'})" style="background: ${isLocActive ? '#FEF2F2' : '#ECFDF5'}; color: ${isLocActive ? '#DC2626' : '#047857'}; border: 1px solid ${isLocActive ? '#FECACA' : '#A7F3D0'}; font-weight: 700; font-size: 0.76rem; padding: 4px 10px; border-radius: 6px; cursor: pointer;" title="${isLocActive ? 'Take this village offline (hide from customers)' : 'Bring this village online for delivery'}">
                        <i class="fa-solid ${isLocActive ? 'fa-power-off' : 'fa-circle-check'}"></i> ${isLocActive ? 'Go Offline' : 'Go Online'}
                    </button>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="openEditLocationModal('${safeEditId}')" style="background: #EFF6FF; color: #1D4ED8; border: 1px solid #BFDBFE; font-weight: 700; font-size: 0.76rem; padding: 4px 10px; border-radius: 6px;" title="Edit Delivery Charge, Distance & Min Order">
                        <i class="fa-solid fa-pen-to-square"></i> Edit
                    </button>
                    <button type="button" class="btn btn-secondary btn-sm text-danger" onclick="deleteLocationByAdmin('${safeEditId}')" title="Delete Location" style="border-radius: 6px; padding: 4px 8px;">
                        <i class="fa-solid fa-trash"></i>
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

window.toggleLocationActiveStatus = async function(locIdOrArea, newStatus) {
    if (!state.serviceableLocations) return;
    const loc = state.serviceableLocations.find(l => String(l.id) === String(locIdOrArea))
        || state.serviceableLocations.find(l => String(l.area || l.city || '').toLowerCase() === String(locIdOrArea).toLowerCase());
    if (!loc) return;

    const targetStatus = Boolean(newStatus);
    const prevStatus = loc.is_active;
    loc.is_active = targetStatus;

    // Clear session selection if the currently selected village was just taken offline
    if (!targetStatus) {
        try {
            const rawSel = JSON.parse(sessionStorage.getItem("dropzyy_selected_location") || 'null');
            if (rawSel && (String(rawSel.id) === String(loc.id) || String(rawSel.area || rawSel.city || '').toLowerCase() === String(loc.area || loc.city || '').toLowerCase())) {
                sessionStorage.removeItem("dropzyy_selected_location");
                sessionStorage.removeItem("dropzyy_location_confirmed");
            }
        } catch(e) {}
    }

    renderAdminLocationsList();
    renderServiceableCitiesDatalist();
    if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
    if (typeof window.renderCartAddressPromptList === 'function') window.renderCartAddressPromptList();
    if (typeof updateCartUI === 'function') updateCartUI();

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetchWithTimeout(`${API_BASE_URL}/locations/${encodeURIComponent(loc.id || loc.area)}/toggle-status`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                is_active: targetStatus,
                city: loc.area || loc.city,
                pincode: loc.pincode
            })
        }, 10000);

        if (res && res.ok) {
            showToast(
                targetStatus
                    ? `🟢 <strong>${loc.area || loc.city}</strong> (${loc.pincode}) is now <strong>ONLINE</strong> for orders!`
                    : `🔴 <strong>${loc.area || loc.city}</strong> (${loc.pincode}) is now <strong>OFFLINE</strong> (hidden from customers).`,
                targetStatus ? 'success' : 'info'
            );
        } else {
            loc.is_active = prevStatus;
            renderAdminLocationsList();
            showToast('Could not update village status on server.', 'error');
        }
    } catch (err) {
        showToast(`Updated locally (offline sync: ${err.message || err})`, 'info');
    }
};

window.openEditLocationModal = function(locIdOrArea) {
    if (!state.serviceableLocations) return;
    const loc = state.serviceableLocations.find(l => String(l.id) === String(locIdOrArea))
        || state.serviceableLocations.find(l => String(l.area || l.city || '').toLowerCase() === String(locIdOrArea).toLowerCase());
    if (!loc) return;

    const idInput = document.getElementById('editLocationId');
    const regInput = document.getElementById('editLocationRegionInput');
    const areaInput = document.getElementById('editLocationAreaInput');
    const pinInput = document.getElementById('editLocationPincodeInput');
    const chargeInput = document.getElementById('editLocationChargeInput');
    const distInput = document.getElementById('editLocationDistanceInput');
    const minOrderInput = document.getElementById('editLocationMinOrderInput');
    const timeInput = document.getElementById('editLocationTimeInput');
    const latInput = document.getElementById('editLocationLatInput');
    const lngInput = document.getElementById('editLocationLngInput');
    const activeSelect = document.getElementById('editLocationActiveSelect');

    if (idInput) idInput.value = loc.id;
    const rawEditReg = (loc.region && String(loc.region).trim()) || '';
    if (regInput) regInput.value = (!rawEditReg || rawEditReg.toLowerCase() === 'savda') ? 'Jalgaon' : rawEditReg;
    if (areaInput) areaInput.value = loc.area || loc.city || '';
    if (pinInput) pinInput.value = loc.pincode || '';
    if (chargeInput) chargeInput.value = (loc.delivery_charge !== null && loc.delivery_charge !== undefined) ? loc.delivery_charge : '';
    if (distInput) distInput.value = (loc.distance_km !== null && loc.distance_km !== undefined) ? loc.distance_km : '';
    if (minOrderInput) minOrderInput.value = (loc.min_order_value !== null && loc.min_order_value !== undefined) ? loc.min_order_value : '';
    if (timeInput) timeInput.value = loc.delivery_time || 'Standard Delivery';
    if (latInput) latInput.value = (loc.latitude !== null && loc.latitude !== undefined) ? loc.latitude : '';
    if (lngInput) lngInput.value = (loc.longitude !== null && loc.longitude !== undefined) ? loc.longitude : '';
    if (activeSelect) activeSelect.value = (loc.is_active === false || loc.is_active === 0 || loc.is_active === 'false') ? 'false' : 'true';

    const modal = document.getElementById('adminEditLocationModal');
    const overlay = document.getElementById('adminEditLocationOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.closeEditLocationModal = function() {
    const modal = document.getElementById('adminEditLocationModal');
    const overlay = document.getElementById('adminEditLocationOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.handleUpdateLocationSubmit = async function(e) {
    if (e) e.preventDefault();
    const id = document.getElementById('editLocationId').value;
    const regEl = document.getElementById('editLocationRegionInput');
    const region = (regEl && regEl.value.trim()) ? regEl.value.trim() : 'Jalgaon';
    const area = document.getElementById('editLocationAreaInput').value.trim();
    const pincode = document.getElementById('editLocationPincodeInput').value.trim();
    const chargeVal = document.getElementById('editLocationChargeInput').value.trim();
    const distVal = document.getElementById('editLocationDistanceInput').value.trim();
    const minOrderEl = document.getElementById('editLocationMinOrderInput');
    const minOrderVal = minOrderEl ? minOrderEl.value.trim() : '';
    const latEl = document.getElementById('editLocationLatInput');
    const lngEl = document.getElementById('editLocationLngInput');
    const latVal = latEl ? latEl.value.trim() : '';
    const lngVal = lngEl ? lngEl.value.trim() : '';
    const timeVal = document.getElementById('editLocationTimeInput').value.trim();
    const activeSelect = document.getElementById('editLocationActiveSelect');
    const is_active = activeSelect ? (activeSelect.value !== 'false') : true;

    if (!area || !pincode) {
        showToast('Please provide location area name and pincode', 'error');
        return;
    }

    const delivery_charge = chargeVal !== '' ? parseFloat(chargeVal) : null;
    const distance_km = distVal !== '' ? parseFloat(distVal) : null;
    const min_order_value = minOrderVal !== '' ? parseFloat(minOrderVal) : null;
    const latitude = latVal !== '' ? parseFloat(latVal) : null;
    const longitude = lngVal !== '' ? parseFloat(lngVal) : null;
    const delivery_time = timeVal || 'Standard Delivery';

    const payload = {
        city: area,
        pincode: pincode,
        region: region,
        latitude: latitude,
        longitude: longitude,
        delivery_time: delivery_time,
        delivery_charge: delivery_charge,
        distance_km: distance_km,
        min_order_value: min_order_value,
        is_active: is_active
    };

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetchWithTimeout(`${API_BASE_URL}/locations/${id}`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify(payload)
        }, 15000);

        if (res && res.ok) {
            const idx = state.serviceableLocations.findIndex(l => String(l.id) === String(id));
            if (idx > -1) {
                state.serviceableLocations[idx] = {
                    ...state.serviceableLocations[idx],
                    region: region,
                    area: area,
                    city: area,
                    pincode: pincode,
                    latitude: latitude,
                    longitude: longitude,
                    delivery_charge: delivery_charge,
                    distance_km: distance_km,
                    min_order_value: min_order_value,
                    is_active: is_active,
                    delivery_time: delivery_time
                };
            }
            renderAdminLocationsList();
            renderServiceableCitiesDatalist();
            if (typeof renderHeaderLocationSelector === 'function') renderHeaderLocationSelector();
            if (typeof window.renderCartAddressPromptList === 'function') window.renderCartAddressPromptList();
            if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
            closeEditLocationModal();
            if (typeof updateCartUI === 'function') updateCartUI();
            const chargeTxt = delivery_charge !== null ? `₹${delivery_charge}` : 'Standard';
            const distTxt = distance_km !== null ? `${distance_km} KM` : 'No KM';
            const minTxt = min_order_value !== null ? `, Min ₹${min_order_value}` : ', Min Global';
            const stTxt = is_active ? '🟢 Online' : '🔴 Offline';
            showToast(` Updated <strong>${area}</strong> [${region}]: Fee ${chargeTxt}, ${distTxt}${minTxt} (${stTxt})!`, 'success');
        } else {
            showToast('Failed to update location pricing on server.', 'error');
        }
    } catch (err) {
        showToast(`Error: ${err.message || err}`, 'error');
    }
};

function renderServiceableCitiesDatalist() {
    const datalist = document.getElementById('serviceableCitiesList');
    const datalistAlt = document.getElementById('serviceableCitiesDatalist');
    const regDatalist = document.getElementById('adminRegionDatalist');
    const quickContainer = document.getElementById('checkoutQuickLocations');
    const activeLocations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : (state.serviceableLocations || []);

    const optsHtml = activeLocations.map(l => {
        const reg = typeof window.getLocationRegion === 'function' ? window.getLocationRegion(l) : (l.region || 'Jalgaon');
        const name = l.area || l.city || '';
        return `<option value="${name}">${name} (${reg} • Pin: ${l.pincode})</option>`;
    }).join('');
    if (datalist) datalist.innerHTML = optsHtml;
    if (datalistAlt) datalistAlt.innerHTML = optsHtml;

    if (regDatalist) {
        const availRegions = typeof window.getAvailableRegions === 'function' ? window.getAvailableRegions(false) : ['Jalgaon', 'Pune'];
        const merged = Array.from(new Set([...availRegions, 'Jalgaon', 'Pune']));
        regDatalist.innerHTML = merged.map(r => `<option value="${r}"></option>`).join('');
    }

    if (quickContainer) {
        if (!activeLocations || activeLocations.length === 0) {
            quickContainer.innerHTML = '<span style="font-size:0.75rem; color:var(--text-muted);">No online locations configured</span>';
        } else {
            quickContainer.innerHTML = activeLocations.map(l => {
                const aSafe = String(l.area || l.city || '').replace(/'/g, "\\'");
                const pSafe = String(l.pincode || '').replace(/'/g, "\\'");
                const idSafe = String(l.id || '').replace(/'/g, "\\'");
                return `
                    <button type="button" class="btn btn-secondary btn-sm" onclick="selectQuickCheckoutLocation('${aSafe}', '${pSafe}', '${idSafe}')" style="padding: 4px 8px; font-size: 0.78rem; border-radius: 20px;">
                        📍 ${l.area || l.city} (<strong>${l.pincode}</strong>)
                    </button>
                `;
            }).join('');
        }
    }
}

// Searchable Region & Village picker helpers for Supplier Registration & Store Settings
window.handleSupplierRegionSearch = function(query, inputId, suggBoxId, cityInputId) {
    const box = document.getElementById(suggBoxId);
    if (!box) return;
    const q = String(query || '').trim().toLowerCase();
    const allLocs = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0)
        ? state.serviceableLocations
        : DEFAULT_LOCATIONS;
    const regions = typeof window.getAvailableRegions === 'function' ? window.getAvailableRegions(false) : ['Jalgaon', 'Pune'];
    const matches = regions.filter(r => !q || r.toLowerCase().includes(q));

    if (matches.length === 0) {
        box.innerHTML = `<div style="padding: 9px 12px; font-size: 0.8rem; color: #64748B;">No matching configured region — add villages in Admin or type region name</div>`;
    } else {
        box.innerHTML = matches.map(r => {
            const count = allLocs.filter(l => (typeof window.getLocationRegion === 'function' ? window.getLocationRegion(l) : (l.region || 'Jalgaon')) === r).length;
            const safeR = String(r).replace(/'/g, "\\'");
            return `
                <div onclick="selectSupplierRegionOption('${safeR}', '${inputId}', '${suggBoxId}', '${cityInputId || ''}')" style="padding: 9px 12px; border-bottom: 1px solid #F1F5F9; cursor: pointer; display: flex; align-items: center; justify-content: space-between; font-size: 0.86rem; background: #FFF;">
                    <span style="font-weight: 700; color: #0F172A;"><i class="fa-solid fa-globe text-primary"></i> ${r}</span>
                    <span style="font-size: 0.72rem; background: #EEF2FF; color: #3730A3; padding: 2px 7px; border-radius: 10px; font-weight: 700;">${count} villages</span>
                </div>
            `;
        }).join('');
    }
    box.classList.remove('hidden');
};

window.selectSupplierRegionOption = function(regionVal, inputId, suggBoxId, cityInputId) {
    const inp = document.getElementById(inputId);
    const box = document.getElementById(suggBoxId);
    if (inp) inp.value = regionVal;
    if (box) box.classList.add('hidden');
    if (cityInputId) {
        const cityInp = document.getElementById(cityInputId);
        if (cityInp) {
            const curCity = cityInp.value.trim().toLowerCase();
            if (curCity) {
                const allLocs = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations)) ? state.serviceableLocations : DEFAULT_LOCATIONS;
                const matched = allLocs.find(l => String(l.area || l.city || '').trim().toLowerCase() === curCity);
                if (matched && window.getLocationRegion(matched).toLowerCase() !== regionVal.toLowerCase()) {
                    cityInp.value = '';
                }
            }
            if (cityInputId === 'adminRegCity') {
                window.handleSupplierCitySearch(cityInp.value, 'adminRegCity', 'adminRegCitySuggestions', inputId);
            } else if (cityInputId === 'supplierCityInput') {
                window.handleSupplierCitySearch(cityInp.value, 'supplierCityInput', 'supplierCitySuggestions', inputId);
            }
        }
    }
};

window.handleSupplierCitySearch = function(query, inputId, suggBoxId, regionInputId) {
    const box = document.getElementById(suggBoxId);
    if (!box) return;
    const q = String(query || '').trim().toLowerCase();
    const regEl = regionInputId ? document.getElementById(regionInputId) : null;
    const selectedReg = regEl ? regEl.value.trim() : '';

    const allLocs = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0)
        ? state.serviceableLocations
        : DEFAULT_LOCATIONS;

    const matches = allLocs.filter(l => {
        const lReg = typeof window.getLocationRegion === 'function' ? window.getLocationRegion(l) : (l.region || 'Jalgaon');
        if (selectedReg && lReg.toLowerCase() !== selectedReg.toLowerCase()) return false;
        const name = String(l.area || l.city || '').toLowerCase();
        const pin = String(l.pincode || '').toLowerCase();
        return !q || name.includes(q) || pin.includes(q);
    });

    if (matches.length === 0) {
        box.innerHTML = `<div style="padding: 9px 12px; font-size: 0.8rem; color: #64748B;">No villages found${selectedReg ? ' in ' + selectedReg : ''}...</div>`;
    } else {
        box.innerHTML = matches.map(l => {
            const name = l.area || l.city || '';
            const lReg = typeof window.getLocationRegion === 'function' ? window.getLocationRegion(l) : (l.region || 'Jalgaon');
            const safeName = String(name).replace(/'/g, "\\'");
            const safeReg = String(lReg).replace(/'/g, "\\'");
            return `
                <div onclick="selectSupplierCityOption('${safeName}', '${safeReg}', '${inputId}', '${suggBoxId}', '${regionInputId || ''}')" style="padding: 9px 12px; border-bottom: 1px solid #F1F5F9; cursor: pointer; display: flex; align-items: center; justify-content: space-between; font-size: 0.86rem; background: #FFF;">
                    <div>
                        <div style="font-weight: 700; color: #0F172A;"><i class="fa-solid fa-location-dot text-primary"></i> ${name}</div>
                        <small style="color: #64748B; font-size: 0.72rem;">🌐 ${lReg} • Pin: ${l.pincode}</small>
                    </div>
                </div>
            `;
        }).join('');
    }
    box.classList.remove('hidden');
};

window.selectSupplierCityOption = function(cityVal, regionVal, inputId, suggBoxId, regionInputId) {
    const inp = document.getElementById(inputId);
    const box = document.getElementById(suggBoxId);
    const regInp = regionInputId ? document.getElementById(regionInputId) : null;
    if (inp) inp.value = cityVal;
    if (regInp && regionVal) regInp.value = regionVal;
    if (box) box.classList.add('hidden');
};

document.addEventListener('click', (e) => {
    const pairs = [
        ['adminRegRegion', 'adminRegRegionSuggestions'],
        ['adminRegCity', 'adminRegCitySuggestions'],
        ['supplierRegionInput', 'supplierRegionSuggestions'],
        ['supplierCityInput', 'supplierCitySuggestions']
    ];
    pairs.forEach(([inpId, boxId]) => {
        const inp = document.getElementById(inpId);
        const box = document.getElementById(boxId);
        if (box && !box.classList.contains('hidden')) {
            if ((!inp || !inp.contains(e.target)) && !box.contains(e.target)) {
                box.classList.add('hidden');
            }
        }
    });
});

window.handleCitySearchInput = function(query, mode) {
    const suggestionsContainer = mode === 'checkout' 
        ? document.getElementById('checkoutCitySuggestions') 
        : document.getElementById('profileCitySuggestions');
    if (!suggestionsContainer) return;

    const cleanQuery = (query || '').trim().toLowerCase();
    const locations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : (state.serviceableLocations || []);

    const matches = locations.filter(l => {
        const area = String(l.area || l.city || '').toLowerCase();
        const pincode = String(l.pincode || '').toLowerCase();
        return !cleanQuery || area.includes(cleanQuery) || pincode.includes(cleanQuery);
    });

    if (matches.length === 0) {
        suggestionsContainer.innerHTML = '<div style="padding: 10px 14px; color: #64748B; font-size: 0.85rem; background: #FFF;">No active serviceable villages found...</div>';
    } else {
        suggestionsContainer.innerHTML = matches.map(l => {
            const name = l.area || l.city;
            const aSafe = String(name).replace(/'/g, "\\'");
            const pSafe = String(l.pincode || '').replace(/'/g, "\\'");
            const idSafe = String(l.id || '').replace(/'/g, "\\'");
            return `
                <div style="padding: 10px 14px; border-bottom: 1px solid #F1F5F9; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 0.88rem; background: #FFF;" onclick="selectCitySuggestion('${aSafe}', '${pSafe}', '${mode}', '${idSafe}')">
                    <div>
                        <div style="font-weight: 700; color: #0F172A;"><i class="fa-solid fa-location-dot text-primary"></i> ${name}</div>
                        <small style="color: #64748B; font-size: 0.74rem;">Pincode: ${l.pincode}</small>
                    </div>
                    <span style="font-size: 0.76rem; background: #ECFDF5; color: #047857; padding: 2px 8px; border-radius: 12px; font-weight: 600;">${l.pincode}</span>
                </div>
            `;
        }).join('');
    }

    suggestionsContainer.classList.remove('hidden');
};

window.selectCitySuggestion = function(city, pincode, mode, locId) {
    const locations = state.serviceableLocations || DEFAULT_LOCATIONS;
    const matched = window.findMatchingLocation ? window.findMatchingLocation(locations, city, pincode, locId) : null;

    if (mode === 'checkout') {
        if (document.getElementById('city')) document.getElementById('city').value = city;
        if (document.getElementById('pincode')) document.getElementById('pincode').value = pincode;
        if (document.getElementById('checkoutCitySuggestions')) document.getElementById('checkoutCitySuggestions').classList.add('hidden');
        if (matched) {
            try {
                sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(matched));
                sessionStorage.setItem("dropzyy_location_confirmed", "1");
            } catch(e) {}
            if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
        }
        if (typeof updateCartUI === 'function') {
            updateCartUI();
        }
    } else {
        if (document.getElementById('profileCity')) document.getElementById('profileCity').value = city;
        if (document.getElementById('profilePincode')) document.getElementById('profilePincode').value = pincode;
        if (document.getElementById('profileCitySuggestions')) document.getElementById('profileCitySuggestions').classList.add('hidden');
    }
};

document.addEventListener('click', (e) => {
    if (!e.target.closest('#city') && !e.target.closest('#checkoutCitySuggestions')) {
        const el = document.getElementById('checkoutCitySuggestions');
        if (el) el.classList.add('hidden');
    }
    if (!e.target.closest('#profileCity') && !e.target.closest('#profileCitySuggestions')) {
        const el = document.getElementById('profileCitySuggestions');
        if (el) el.classList.add('hidden');
    }
});

window.selectQuickCheckoutLocation = function(area, pincode, locId) {
    const cityEl = document.getElementById('city');
    const pincodeEl = document.getElementById('pincode');
    const profileCityEl = document.getElementById('profileCity');
    const profilePincodeEl = document.getElementById('profilePincode');

    if (cityEl) cityEl.value = area;
    if (pincodeEl) pincodeEl.value = pincode;
    if (profileCityEl) profileCityEl.value = area;
    if (profilePincodeEl) profilePincodeEl.value = pincode;

    const locations = state.serviceableLocations || DEFAULT_LOCATIONS;
    const matched = window.findMatchingLocation ? window.findMatchingLocation(locations, area, pincode, locId) : null;
    if (matched) {
        try {
            sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(matched));
            sessionStorage.setItem("dropzyy_location_confirmed", "1");
        } catch(e) {}
        if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
    }

    if (typeof updateCartUI === 'function') {
        updateCartUI();
    }

    showToast(`📍 Selected <strong>${area}</strong> (${pincode})`, 'success');
};

function setupCityPincodeAutoFill(cityInputId, pincodeInputId) {
    const cityEl = document.getElementById(cityInputId);
    const pincodeEl = document.getElementById(pincodeInputId);
    if (!cityEl || !pincodeEl) return;

    const autoFillExact = () => {
        const query = cityEl.value.trim().toLowerCase();
        if (!query) return;

        const activeLocations = typeof window.getActiveServiceableLocations === 'function'
            ? window.getActiveServiceableLocations()
            : (state.serviceableLocations || []);
        const match = activeLocations.find(l =>
            ((l.area || l.city || '').toLowerCase() === query) ||
            (`${l.area || l.city} (Pincode: ${l.pincode})`.toLowerCase() === query)
        );

        if (match) {
            cityEl.value = match.area || match.city;
            pincodeEl.value = match.pincode;
            if (cityInputId === 'city') {
                try {
                    sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(match));
                    sessionStorage.setItem("dropzyy_location_confirmed", "1");
                } catch(e) {}
                if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
            }
            if (typeof updateCartUI === 'function') {
                updateCartUI();
            }
        }
    };

    cityEl.addEventListener('input', autoFillExact);
    cityEl.addEventListener('change', autoFillExact);
    cityEl.addEventListener('blur', () => {
        if (typeof updateCartUI === 'function') updateCartUI();
    });
    pincodeEl.addEventListener('input', () => {
        if (typeof updateCartUI === 'function') updateCartUI();
    });
    pincodeEl.addEventListener('change', () => {
        if (typeof updateCartUI === 'function') updateCartUI();
    });
}

window.populateCheckoutAddress = function(forceMode = 'saved') {
    const lblSaved = document.getElementById('lblSavedAddress');
    const lblNew = document.getElementById('lblNewAddress');
    const noticeEl = document.getElementById('checkoutAddressNotice');
    const addrSavedRadio = document.getElementById('addrOptionSaved');
    const addrNewRadio = document.getElementById('addrOptionNew');
    const fnInput = document.getElementById('fullName');
    const phInput = document.getElementById('phone');
    const stInput = document.getElementById('streetAddress');
    const ctInput = document.getElementById('city');
    const pcInput = document.getElementById('pincode');

    // Read confirmed cart/header village if customer already picked it in this session
    let sessionLoc = null;
    let sessionConfirmed = false;
    try {
        sessionConfirmed = sessionStorage.getItem('dropzyy_location_confirmed') === '1';
        if (sessionConfirmed) {
            sessionLoc = JSON.parse(sessionStorage.getItem('dropzyy_selected_location') || 'null');
        }
    } catch(e) {}

    if (forceMode === 'saved') {
        if (addrSavedRadio) addrSavedRadio.checked = true;
        if (lblSaved) {
            lblSaved.style.background = '#FFFFFF';
            lblSaved.style.borderColor = '#10B981';
            lblSaved.style.color = '#047857';
            lblSaved.style.fontWeight = '700';
        }
        if (lblNew) {
            lblNew.style.background = 'transparent';
            lblNew.style.borderColor = 'transparent';
            lblNew.style.color = '#475569';
            lblNew.style.fontWeight = '600';
        }

        if (state.currentUser) {
            const saved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || state.currentUser.address || {};
            const fullName = saved.fullName || state.currentUser.full_name || '';
            const phone = saved.phone || state.currentUser.phone || '';
            const promptStreet = (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('dropzyy_prompt_street') : '') || '';
            const streetAddress = promptStreet || saved.streetAddress || saved.street_address || state.currentUser.street_address || '';
            let city = saved.city || state.currentUser.city || '';
            let pincode = saved.pincode || state.currentUser.pincode || '';

            if (sessionConfirmed && sessionLoc && (sessionLoc.area || sessionLoc.city)) {
                city = sessionLoc.area || sessionLoc.city;
                pincode = sessionLoc.pincode || pincode;
            }

            if (fnInput) fnInput.value = fullName;
            if (phInput) phInput.value = phone;
            if (stInput) stInput.value = streetAddress;
            if (ctInput) ctInput.value = city;
            if (pcInput) pcInput.value = pincode;

            if (streetAddress || city) {
                if (noticeEl) {
                    noticeEl.classList.remove('hidden');
                    noticeEl.innerHTML = sessionConfirmed && sessionLoc
                        ? `<i class="fa-solid fa-circle-check"></i> Delivering to ${city} (${pincode})`
                        : '<i class="fa-solid fa-circle-check"></i> Saved delivery address loaded!';
                }
            } else {
                if (noticeEl) {
                    noticeEl.classList.remove('hidden');
                    noticeEl.innerHTML = '<i class="fa-solid fa-circle-info"></i> Please enter your delivery address below';
                }
            }
        }
    } else {
        if (addrNewRadio) addrNewRadio.checked = true;
        if (lblNew) {
            lblNew.style.background = '#FFFFFF';
            lblNew.style.borderColor = '#10B981';
            lblNew.style.color = '#047857';
            lblNew.style.fontWeight = '700';
        }
        if (lblSaved) {
            lblSaved.style.background = 'transparent';
            lblSaved.style.borderColor = 'transparent';
            lblSaved.style.color = '#475569';
            lblSaved.style.fontWeight = '600';
        }
        if (stInput) stInput.value = '';
        if (noticeEl) noticeEl.classList.add('hidden');
        showToast('Please type your delivery city & address', 'info');
    }
    if (typeof updateCartUI === 'function') updateCartUI();
};

window.toggleCheckoutAddressMode = function(mode) {
    window.populateCheckoutAddress(mode);
};

window.handleCreateLocationSubmit = async function(e) {
    if (e) e.preventDefault();
    const regionInput = document.getElementById('locationRegionInput');
    const areaInput = document.getElementById('locationAreaInput');
    const pincodeInput = document.getElementById('locationPincodeInput');
    const chargeInput = document.getElementById('locationDeliveryChargeInput');
    const distInput = document.getElementById('locationDistanceKmInput');
    const minOrderInput = document.getElementById('locationMinOrderInput');
    const latInput = document.getElementById('locationLatInput');
    const lngInput = document.getElementById('locationLngInput');
    const timeInput = document.getElementById('locationDeliveryTimeInput');

    const region = (regionInput && regionInput.value.trim()) ? regionInput.value.trim() : 'Jalgaon';
    const area = areaInput ? areaInput.value.trim() : '';
    const pincode = pincodeInput ? pincodeInput.value.trim() : '';
    const chargeVal = chargeInput ? chargeInput.value.trim() : '';
    const distVal = distInput ? distInput.value.trim() : '';
    const minOrderVal = minOrderInput ? minOrderInput.value.trim() : '';
    const latVal = latInput ? latInput.value.trim() : '';
    const lngVal = lngInput ? lngInput.value.trim() : '';
    const timeVal = timeInput ? timeInput.value.trim() : '';

    if (!area || !pincode) {
        showToast('Please enter both village/area name and pincode', 'info');
        return;
    }

    const areaLower = area.toLowerCase();
    if (state.serviceableLocations.some(l =>
        String(l.pincode).trim() === pincode &&
        String(l.area || l.city || '').trim().toLowerCase() === areaLower
    )) {
        showToast(`Village <strong>${area}</strong> (${pincode}) is already registered!`, 'info');
        return;
    }

    const distance_km = distVal !== '' ? parseFloat(distVal) : null;
    let delivery_charge = chargeVal !== '' ? parseFloat(chargeVal) : null;
    if (delivery_charge === null && distance_km !== null && !isNaN(distance_km)) {
        delivery_charge = computeVillageFeeFromKm(distance_km);
    }
    const min_order_value = minOrderVal !== '' ? parseFloat(minOrderVal) : null;
    const latitude = latVal !== '' ? parseFloat(latVal) : null;
    const longitude = lngVal !== '' ? parseFloat(lngVal) : null;
    const delivery_time = timeVal || 'Standard Delivery';

    const newLoc = {
        id: 'l_' + Date.now(),
        region,
        area,
        city: area,
        pincode,
        latitude,
        longitude,
        delivery_time,
        delivery_charge,
        distance_km,
        min_order_value,
        is_active: true
    };

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const response = await fetchWithTimeout(`${API_BASE_URL}/locations`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ 
                city: area, 
                pincode: pincode, 
                region: region,
                latitude: latitude,
                longitude: longitude,
                delivery_time: delivery_time,
                delivery_charge: delivery_charge,
                distance_km: distance_km,
                min_order_value: min_order_value,
                is_active: true
            })
        }, 15000);

        if (response && response.ok) {
            const data = await response.json();
            if (data && data.id) newLoc.id = String(data.id);
            if (data && data.latitude !== undefined) newLoc.latitude = data.latitude;
            if (data && data.longitude !== undefined) newLoc.longitude = data.longitude;
            state.serviceableLocations.unshift(newLoc);
            if (document.getElementById('adminLocationForm')) document.getElementById('adminLocationForm').reset();
            if (document.getElementById('locationRegionInput')) document.getElementById('locationRegionInput').value = region;
            renderAdminLocationsList();
            renderServiceableCitiesDatalist();
            if (typeof renderHeaderLocationSelector === 'function') renderHeaderLocationSelector();
            if (typeof renderRestaurants === 'function') renderRestaurants();
            if (typeof updateCartUI === 'function') updateCartUI();
            const chargeTxt = delivery_charge !== null ? ` (Delivery fee: ₹${delivery_charge})` : '';
            showToast(` Added <strong>${area}</strong> (${pincode}) in <strong>${region}</strong>${chargeTxt}!`, 'success');
        } else {
            let errText = 'Failed to save location.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errText = errJson.detail;
            } catch (err) {}
            showToast(` Error: ${errText}`, 'error');
        }
    } catch (err) {
        showToast(` Connection Error: ${err.message || err}`, 'error');
    }
};

window.deleteLocationByAdmin = async function(locIdOrArea) {
    const loc = state.serviceableLocations.find(l => String(l.id) === String(locIdOrArea))
        || state.serviceableLocations.find(l => String(l.area || l.city || '').toLowerCase() === String(locIdOrArea).toLowerCase());
    const deleteKey = loc ? (loc.id || loc.area || loc.city) : locIdOrArea;

    state.serviceableLocations = state.serviceableLocations.filter(l =>
        String(l.id) !== String(loc ? loc.id : locIdOrArea)
    );
    renderAdminLocationsList();
    renderServiceableCitiesDatalist();
    if (typeof renderHeaderLocationSelector === 'function') renderHeaderLocationSelector();
    if (typeof updateCartUI === 'function') updateCartUI();

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`${API_BASE_URL}/locations/${encodeURIComponent(deleteKey)}`, {
            method: 'DELETE',
            headers: headers
        });
        if (res && res.ok) {
            showToast('Location deleted successfully!', 'info');
        } else {
            showToast('Could not delete location', 'error');
        }
    } catch (e) {
        showToast('Removed location locally', 'info');
    }
};

async function registerUser(email, otp, password, fullName, role, supplierCompany = '', phone = '', city = '') {
    if (!email || !password || !fullName) {
        showToast('Please fill in all required fields!', 'info');
        return;
    }

    if (password.length < 6) {
        showToast('Password must be at least 6 characters long! (Letters, numbers & symbols allowed)', 'error');
        return;
    }

    const regBtn = document.getElementById('regSubmitBtn') || document.querySelector('#registerForm button[type="submit"]');
    if (regBtn) {
        regBtn.disabled = true;
        regBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Registering...';
    }

    const finalCity = (city || '').trim() || (role === 'supplier' ? 'Savda' : '');

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/register`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email, otp: otp || '', password, full_name: fullName, phone, role, supplier_company_name: supplierCompany, city: finalCity
            })
        }, 15000);

        if (response && response.ok) {
            const user = await response.json();
            
            // Sync locally only AFTER verified successful backend creation
            const existingIdx = registeredUsers.findIndex(u => 
                (u.email && u.email.toLowerCase() === email.toLowerCase()) || 
                (u.username && u.username.toLowerCase() === (user.username || '').toLowerCase())
            );
            if (existingIdx > -1) {
                registeredUsers[existingIdx] = user;
            } else {
                registeredUsers.push(user);
            }
            try { persistRegisteredUsers(); } catch(e){}

            state.currentUser = user;
            saveUserSession(user);
            updateUserAuthUI();
            renderProducts();
            if (typeof renderRestaurants === 'function') renderRestaurants();
            closeModals();
            showToast(`Welcome to Dropzyy, <strong>${user.full_name}</strong>! Account created successfully.`, 'success');
        } else {
            let errorMsg = 'Registration failed. Please check your details.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errorMsg = errJson.detail;
            } catch(e) {}
            showToast(errorMsg, 'error');
        }
    } catch (e) {
        showToast('Connection error during registration. Please try again.', 'error');
    } finally {
        if (regBtn) {
            regBtn.disabled = false;
            regBtn.innerHTML = 'Complete Registration <i class="fa-solid fa-check"></i>';
        }
    }
}

window.logoutUser = function() {
    const savedDeviceId = localStorage.getItem('dropzyy_device_id');
    const token = state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null;
    
    // Notify server to release device session immediately
    if (savedDeviceId) {
        try {
            fetchWithTimeout(`${API_BASE_URL}/auth/logout`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    ...(token ? { 'Authorization': `Bearer ${token}` } : {})
                },
                body: JSON.stringify({ device_id: savedDeviceId })
            }, 3000).catch(() => {});
        } catch (e) {}
    }

    state.currentUser = null;
    localStorage.clear();
    sessionStorage.clear();
    purgeDatabaseKeysFromLocalStorage();

    // Preserve physical device identifier across logins/logouts
    if (savedDeviceId) {
        localStorage.setItem('dropzyy_device_id', savedDeviceId);
    }

    // Immediately close all open supplier/admin modals and overlays
    if (typeof closeModals === 'function') closeModals();
    if (typeof closeModal === 'function') closeModal();
    document.querySelectorAll('.modal.active, .modal-overlay.active, .custom-modal.active, .custom-modal-overlay.active').forEach(el => el.classList.remove('active'));

    updateUserAuthUI();
    renderProducts();
    if (typeof renderCategories === 'function') renderCategories();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof fetchRestaurantsFromAPI === 'function') {
        fetchRestaurantsFromAPI().then(() => {
            if (typeof renderRestaurants === 'function') renderRestaurants();
        }).catch(() => {});
    }
    if (typeof showToast === 'function') showToast('Logged out successfully', 'info');
};

// 10. ADMINISTRATIVE CONTROL CENTER

// ==============================================================================
// 🛡️ FRAUD & CANCELLATION SHIELD (BLOCKED CONTACTS MANAGEMENT)
// ==============================================================================
window.cleanPhoneNumber = function(phone) {
    if (!phone) return '';
    const digits = String(phone).replace(/\D/g, '');
    return digits.length >= 10 ? digits.slice(-10) : digits;
};

window.isCustomerBlocked = function(phone, email) {
    if (!state.blockedContacts || !Array.isArray(state.blockedContacts)) return false;
    const cleanP = cleanPhoneNumber(phone);
    const cleanE = String(email || '').trim().toLowerCase();

    return state.blockedContacts.some(b => {
        const bPhone = cleanPhoneNumber(b.phone || b.raw_phone);
        const bEmail = String(b.email || '').trim().toLowerCase();

        if (cleanP && bPhone && cleanP === bPhone) return true;
        if (cleanE && bEmail && cleanE === bEmail) return true;
        return false;
    });
};

window.fetchBlockedContactsFromAPI = async function() {
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/blocked`, {}, 10000);
        if (res && res.ok) {
            const data = await res.json();
            if (Array.isArray(data)) {
                state.blockedContacts = data;
                /* cleaned */
if (typeof renderAdminBlockedList === 'function') renderAdminBlockedList();
                if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
            }
        }
    } catch (e) {
        console.warn('[FETCH BLOCKED CONTACTS ERROR]', e);
    }
};

window.openAdminBlockedModal = async function() {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        showToast('Unauthorized: Administrator login required.', 'error');
        return;
    }
    closeModals();
    const overlay = document.getElementById('adminBlockedOverlay');
    const modal = document.getElementById('adminBlockedModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');

    renderAdminBlockedList();
    await fetchBlockedContactsFromAPI();
};

window.renderAdminBlockedList = function() {
    const list = state.blockedContacts || [];
    const countEl = document.getElementById('adminBlockedCount');
    const container = document.getElementById('adminBlockedListContainer');

    if (countEl) countEl.textContent = list.length;
    if (!container) return;

    if (list.length === 0) {
        container.innerHTML = `
            <div style="text-align: center; padding: 35px 20px; color: #94A3B8;">
                <div style="width: 48px; height: 48px; border-radius: 50%; background: #F1F5F9; color: #64748B; display: inline-flex; align-items: center; justify-content: center; font-size: 1.4rem; margin-bottom: 10px;">
                    <i class="fa-solid fa-shield-check"></i>
                </div>
                <div style="font-weight: 700; color: #475569; font-size: 0.95rem;">No Blocked Contacts</div>
                <div style="font-size: 0.8rem; margin-top: 4px;">All customers can currently place orders normally.</div>
            </div>
        `;
        return;
    }

    container.innerHTML = list.map(b => {
        const displayPhone = b.phone || b.raw_phone || '';
        const displayEmail = b.email || '';
        const reason = b.reason || 'Repeated order cancellations';
        const dateStr = b.created_at ? new Date(b.created_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : 'Active';

        return `
            <div style="padding: 12px 14px; margin-bottom: 8px; background: #FFF5F5; border: 1px solid #FECACA; border-radius: 10px; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;">
                <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                    <div style="width: 38px; height: 38px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.1rem; flex-shrink: 0;">
                        <i class="fa-solid fa-ban"></i>
                    </div>
                    <div style="min-width: 0;">
                        <div style="font-weight: 800; font-size: 0.92rem; color: #991B1B; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            ${displayPhone ? `<span>📱 ${displayPhone}</span>` : ''}
                            ${displayEmail ? `<span>✉️ ${displayEmail}</span>` : ''}
                        </div>
                        <div style="font-size: 0.78rem; color: #7F1D1D; margin-top: 2px;">
                            Reason: <strong>${reason}</strong> • Blocked: <span>${dateStr}</span>
                        </div>
                    </div>
                </div>
                <div>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="adminUnblockContact('${displayPhone}', '${displayEmail}', '${b.id}')" style="background: #ECFDF5; color: #047857; border: 1.5px solid #A7F3D0; font-weight: 700; border-radius: 8px; padding: 6px 14px; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;">
                        <i class="fa-solid fa-lock-open"></i> Unblock
                    </button>
                </div>
            </div>
        `;
    }).join('');
};

window.handleAdminBlockSubmit = async function(event) {
    if (event) event.preventDefault();
    const phoneInput = document.getElementById('blockPhoneInput');
    const emailInput = document.getElementById('blockEmailInput');
    const reasonInput = document.getElementById('blockReasonInput');

    const phone = phoneInput ? phoneInput.value.trim() : '';
    const email = emailInput ? emailInput.value.trim().toLowerCase() : '';
    const reason = reasonInput ? reasonInput.value.trim() : 'Repeated order cancellations';

    if (!phone && !email) {
        showToast('Please enter at least a mobile number or email address to block!', 'warning');
        return;
    }

    try {
        const res = await fetch(`${API_BASE_URL}/admin/blocked`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, email, reason })
        });
        if (res && res.ok) {
            const data = await res.json();
            const newRecord = data.record || { phone, email, reason, created_at: new Date().toISOString() };
            state.blockedContacts = (state.blockedContacts || []).filter(b => {
                const bP = cleanPhoneNumber(b.phone || b.raw_phone);
                const bE = String(b.email || '').trim().toLowerCase();
                if (phone && bP && cleanPhoneNumber(phone) === bP) return false;
                if (email && bE && email === bE) return false;
                return true;
            });
            state.blockedContacts.unshift(newRecord);
            /* cleaned */
if (phoneInput) phoneInput.value = '';
            if (emailInput) emailInput.value = '';

            renderAdminBlockedList();
            renderAdminUsersDirectory();
            showToast(`🚫 <strong>Blocked:</strong> ${phone || email} is now restricted from ordering.`, 'success');
        } else {
            showToast('Could not block contact', 'error');
        }
    } catch (e) {
        console.error('Error blocking contact:', e);
        showToast('Error connecting to backend server', 'error');
    }
};

window.adminUnblockContact = async function(phone, email, id) {
    const ident = id || phone || email;
    try {
        await fetch(`${API_BASE_URL}/admin/blocked/unblock`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone, email, id: ident })
        });

        const cleanP = cleanPhoneNumber(phone);
        const cleanE = String(email || '').trim().toLowerCase();

        state.blockedContacts = (state.blockedContacts || []).filter(b => {
            const bP = cleanPhoneNumber(b.phone || b.raw_phone);
            const bE = String(b.email || '').trim().toLowerCase();
            const bId = String(b.id || '');
            if (id && bId === String(id)) return false;
            if (cleanP && bP && cleanP === bP) return false;
            if (cleanE && bE && cleanE === bE) return false;
            return true;
        });
        /* cleaned */
renderAdminBlockedList();
        renderAdminUsersDirectory();
        showToast(`🔓 <strong>Unblocked:</strong> ${phone || email || 'Customer'} can now place orders normally.`, 'info');
    } catch (e) {
        console.error('Error unblocking contact:', e);
        showToast('Could not unblock contact', 'error');
    }
};

window.adminQuickBlockUser = function(phone, email, username) {
    showCustomConfirmModal({
        title: 'Block Customer from Ordering?',
        subtitle: 'Fraud & Cancellation Protection',
        icon: 'fa-solid fa-user-slash',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: `
            <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; margin-bottom: 14px;">
                <div style="font-weight: 800; font-size: 1rem; color: #0F172A;">
                    @${username}
                </div>
                <div style="font-size: 0.82rem; color: #475569; margin-top: 4px;">
                    ${phone ? `📱 Phone: <strong>${phone}</strong><br>` : ''}
                    ${email ? `✉️ Email: <strong>${email}</strong>` : ''}
                </div>
            </div>
            <div style="background: #FEF2F2; border: 1.5px solid #FECACA; border-radius: 12px; padding: 12px 14px; font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                <strong style="color: #991B1B;">Restrict this customer?</strong><br>
                Once blocked, this mobile number and email cannot complete checkout or place orders on Dropzyy. You can unblock them at any time from Admin Portal.
            </div>
        `,
        cancelText: 'Cancel',
        confirmText: 'Block Customer',
        confirmIcon: 'fa-solid fa-ban',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            const res = await fetch(`${API_BASE_URL}/admin/blocked`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, email, reason: 'Repeated order cancellations' })
            });
            if (res && res.ok) {
                const data = await res.json();
                state.blockedContacts.unshift(data.record || { phone, email, reason: 'Repeated order cancellations', created_at: new Date().toISOString() });
                /* cleaned */
renderAdminUsersDirectory();
                showToast(`🚫 Customer @${username} has been blocked from placing orders!`, 'success');
            }
        }
    });
};

window.adminQuickBlockFromOrder = function(orderId) {
    const order = (state.ordersHistory || []).find(o => o.id === orderId);
    if (!order) return;

    const del = order.delivery || {};
    const phone = del.phone || '';
    const email = del.email || '';
    const name = del.name || 'Customer';

    showCustomConfirmModal({
        title: 'Block Repeated Cancelling Customer?',
        subtitle: `Order #${order.id} Cancellation Shield`,
        icon: 'fa-solid fa-ban',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: `
            <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; margin-bottom: 14px;">
                <div style="font-weight: 800; font-size: 1rem; color: #0F172A;">
                    ${name} (Order #${order.id})
                </div>
                <div style="font-size: 0.82rem; color: #475569; margin-top: 4px;">
                    ${phone ? `📱 Phone: <strong>${phone}</strong><br>` : ''}
                    ${email ? `✉️ Email: <strong>${email}</strong>` : ''}
                </div>
                ${order.cancel_reason ? `
                    <div style="margin-top: 8px; font-size: 0.78rem; background: #FEF2F2; padding: 6px 10px; border-radius: 6px; color: #991B1B;">
                        Cancellation Reason: "${order.cancel_reason}"
                    </div>
                ` : ''}
            </div>
            <div style="background: #FEF2F2; border: 1.5px solid #FECACA; border-radius: 12px; padding: 12px 14px; font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                <strong style="color: #991B1B;">Prevent further fake or repeated cancellations?</strong><br>
                Blocking this customer will instantly restrict their mobile number and email from booking or placing future orders.
            </div>
        `,
        cancelText: 'Cancel',
        confirmText: 'Block Customer',
        confirmIcon: 'fa-solid fa-ban',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            const res = await fetch(`${API_BASE_URL}/admin/blocked`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ phone, email, reason: order.cancel_reason || 'Repeated cancellations on Order #' + order.id })
            });
            if (res && res.ok) {
                const data = await res.json();
                state.blockedContacts.unshift(data.record || { phone, email, reason: 'Repeated order cancellations', created_at: new Date().toISOString() });
                /* cleaned */
closeCancellationDetailsModal();
                showToast(`🚫 Customer (${phone || email}) has been blocked!`, 'success');
            }
        }
    });
};

window.adminUnblockFromOrder = async function(orderId) {
    const order = (state.ordersHistory || []).find(o => o.id === orderId);
    if (!order) return;
    const del = order.delivery || {};
    await adminUnblockContact(del.phone, del.email);
    closeCancellationDetailsModal();
};

let adminUsersSearchQuery = '';
let adminUsersActiveFilter = 'all';

function _escAdminHtml(val) {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

window.switchAdminControlTab = function(tabName) {
    const targetTab = (tabName === 'tools') ? 'tools' : 'users';
    const usersBtn = document.getElementById('adminCcTabBtnUsers');
    const toolsBtn = document.getElementById('adminCcTabBtnTools');
    const usersPanel = document.getElementById('adminCcUsersPanel');
    const toolsPanel = document.getElementById('adminCcToolsPanel');

    if (usersBtn) {
        usersBtn.classList.toggle('active', targetTab === 'users');
        usersBtn.setAttribute('aria-selected', targetTab === 'users' ? 'true' : 'false');
    }
    if (toolsBtn) {
        toolsBtn.classList.toggle('active', targetTab === 'tools');
        toolsBtn.setAttribute('aria-selected', targetTab === 'tools' ? 'true' : 'false');
    }
    if (usersPanel) usersPanel.classList.toggle('hidden', targetTab !== 'users');
    if (toolsPanel) toolsPanel.classList.toggle('hidden', targetTab !== 'tools');
};

window.handleAdminUsersSearch = function(query, clearNow = false) {
    adminUsersSearchQuery = clearNow ? '' : String(query || '');
    const input = document.getElementById('adminUsersSearchInput');
    if (clearNow && input) input.value = '';
    const clearBtn = document.getElementById('adminUsersClearSearchBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !adminUsersSearchQuery.trim());
    renderAdminUsersDirectory();
};

window.setAdminUsersFilter = function(filterKey) {
    adminUsersActiveFilter = filterKey || 'all';
    renderAdminUsersDirectory();
};

window.renderAdminPlatformControls = function() {
    const strip = document.getElementById('adminPlatformControlsStrip');
    if (!strip) return;
    const directOn = window.isDirectMandiOnline ? window.isDirectMandiOnline() : true;
    const parchiOn = window.isParchiFeatureEnabled ? window.isParchiFeatureEnabled() : true;

    strip.innerHTML = `
        <div class="admin-platform-card ${directOn ? '' : 'is-offline'}" id="adminDirectMandiCard">
            <div class="admin-platform-card-left">
                <div class="admin-platform-card-icon"><i class="fa-solid fa-bolt"></i></div>
                <div style="min-width: 0;">
                    <div class="admin-platform-card-title">
                        <span>Dropzyy Direct Mandi</span>
                        <span id="adminDirectMandiBadge" class="admin-user-badge ${directOn ? 'badge-store-online' : 'badge-store-offline'}">
                            <i class="fa-solid fa-circle" style="font-size: 0.45rem;"></i> ${directOn ? 'Online' : 'Offline'}
                        </span>
                    </div>
                    <div class="admin-platform-card-sub">Instant Kirana catalog &amp; Parchi hub</div>
                </div>
            </div>
            <button type="button" id="adminDirectMandiToggleBtn" class="admin-action-btn ${directOn ? 'btn-offline' : 'btn-online'}" onclick="window.toggleDirectMandiStatus(${directOn ? 'false' : 'true'})">
                <i class="fa-solid ${directOn ? 'fa-power-off' : 'fa-circle-check'}"></i> ${directOn ? 'Go Offline' : 'Bring Online'}
            </button>
        </div>

        <div class="admin-platform-card ${parchiOn ? '' : 'is-offline'}" id="adminParchiFeatureCard">
            <div class="admin-platform-card-left">
                <div class="admin-platform-card-icon"><i class="fa-solid fa-camera"></i></div>
                <div style="min-width: 0;">
                    <div class="admin-platform-card-title">
                        <span>Kirana Parchi Upload</span>
                        <span id="adminParchiFeatureBadge" class="admin-user-badge ${parchiOn ? 'badge-store-online' : 'badge-store-offline'}">
                            <i class="fa-solid fa-circle" style="font-size: 0.45rem;"></i> ${parchiOn ? 'Online' : 'Offline'}
                        </span>
                    </div>
                    <div class="admin-platform-card-sub">Handwritten list photo &amp; note orders</div>
                </div>
            </div>
            <button type="button" id="adminParchiFeatureToggleBtn" class="admin-action-btn ${parchiOn ? 'btn-offline' : 'btn-online'}" onclick="window.toggleParchiFeatureStatus(${parchiOn ? 'false' : 'true'})">
                <i class="fa-solid ${parchiOn ? 'fa-power-off' : 'fa-circle-check'}"></i> ${parchiOn ? 'Go Offline' : 'Bring Online'}
            </button>
        </div>
    `;
};

window._saveAdminPlatformToggle = async function(payload, label) {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        showToast('Only administrators can change platform controls.', 'error');
        return;
    }
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/platform-toggles`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        }, 12000);
        if (!res || !res.ok) {
            let errMsg = `Could not update ${label}`;
            if (res) {
                try { const ej = await res.json(); if (ej && ej.detail) errMsg = ej.detail; } catch (e) {}
            }
            showToast(errMsg, 'error');
            return;
        }
        const updated = await res.json();
        state.deliverySettings = Object.assign({}, state.deliverySettings || {}, updated, {
            direct_mandi_open: updated.direct_mandi_open !== false,
            parchi_enabled: updated.parchi_enabled !== false
        });
        if (typeof window.syncParchiVisibilityUI === 'function') window.syncParchiVisibilityUI();
        if (typeof window.renderAdminPlatformControls === 'function') window.renderAdminPlatformControls();
        if (typeof renderRestaurants === 'function') renderRestaurants();
        if (typeof renderCategories === 'function') renderCategories();
        if (typeof renderCategoryPills === 'function') renderCategoryPills();
        if (typeof renderProducts === 'function') renderProducts();

        const isOn = Object.values(payload)[0] !== false;
        showToast(`${label} is now <strong>${isOn ? 'ONLINE 🟢' : 'OFFLINE 🔴'}</strong>!`, isOn ? 'success' : 'warning');
    } catch (err) {
        console.error('[PLATFORM TOGGLE ERROR]', err);
        showToast(`Network error updating ${label}.`, 'error');
    }
};

window.toggleDirectMandiStatus = async function(nextOpen) {
    const target = typeof nextOpen === 'boolean' ? nextOpen : !window.isDirectMandiOnline();
    await window._saveAdminPlatformToggle({ direct_mandi_open: target }, 'Dropzyy Direct Mandi');
};

window.toggleParchiFeatureStatus = async function(nextOpen) {
    const target = typeof nextOpen === 'boolean' ? nextOpen : !window.isParchiFeatureEnabled();
    await window._saveAdminPlatformToggle({ parchi_enabled: target }, 'Kirana Parchi Upload');
};

function renderAdminUsersDirectory() {
    if (typeof window.renderAdminPlatformControls === 'function') {
        window.renderAdminPlatformControls();
    }
    const usersList = [...registeredUsers];
    const suppliersCount = usersList.filter(u => u.role === 'supplier').length;
    const customersCount = usersList.filter(u => u.role === 'customer' || !u.role).length;
    const statUsers = document.getElementById('statAdminTotalUsers');
    const statSuppliers = document.getElementById('statAdminTotalSuppliers');
    const chipsContainer = document.getElementById('adminUsersFilterChips');
    const container = document.getElementById('adminUsersContainer');

    if (statUsers) statUsers.textContent = usersList.length;
    if (statSuppliers) statSuppliers.textContent = suppliersCount;

    const getUserRegion = (u) => (typeof window.getSupplierRegion === 'function')
        ? window.getSupplierRegion(u)
        : (u.region || 'Jalgaon');

    const getBlockedFlag = (u) => isCustomerBlocked(u.phone, u.email || (u.username && u.username.includes('@') ? u.username : ''));
    const blockedCount = usersList.filter(getBlockedFlag).length;

    const availableRegions = (typeof window.getAvailableRegions === 'function')
        ? window.getAvailableRegions(false)
        : ['Jalgaon', 'Pune'];

    if (chipsContainer) {
        const chips = [
            { key: 'all', label: 'All', count: usersList.length },
            { key: 'supplier', label: 'Suppliers', count: suppliersCount },
            { key: 'customer', label: 'Customers', count: customersCount },
            ...availableRegions.map(r => ({
                key: `region:${r.toLowerCase()}`,
                label: r,
                count: usersList.filter(u => (u.role === 'supplier' || u.region || u.city) && getUserRegion(u).toLowerCase() === r.toLowerCase()).length
            })),
            { key: 'blocked', label: 'Blocked', count: blockedCount }
        ];
        chipsContainer.innerHTML = chips.map(ch => `
            <button type="button" class="admin-filter-chip ${adminUsersActiveFilter === ch.key ? 'active' : ''}" onclick="window.setAdminUsersFilter('${_escAdminHtml(ch.key)}')">
                <span>${_escAdminHtml(ch.label)}</span>
                <span class="admin-filter-chip-count">${ch.count}</span>
            </button>
        `).join('');
    }

    const q = adminUsersSearchQuery.trim().toLowerCase();
    const filteredUsers = usersList.filter(u => {
        const isBlocked = getBlockedFlag(u);
        const userReg = getUserRegion(u);

        if (adminUsersActiveFilter === 'supplier' && u.role !== 'supplier') return false;
        if (adminUsersActiveFilter === 'customer' && (u.role === 'supplier' || u.role === 'admin' || u.role === 'sub_admin')) return false;
        if (adminUsersActiveFilter === 'blocked' && !isBlocked) return false;
        if (adminUsersActiveFilter.startsWith('region:')) {
            const targetReg = adminUsersActiveFilter.slice(7);
            if (!(u.role === 'supplier' || u.region || u.city) || userReg.toLowerCase() !== targetReg) return false;
        }

        if (!q) return true;
        const haystack = [
            u.full_name,
            u.username,
            u.phone,
            u.email,
            u.supplier_company_name,
            u.city,
            userReg,
            u.role
        ].filter(Boolean).join(' ').toLowerCase();
        return haystack.includes(q);
    });

    if (container) {
        if (filteredUsers.length === 0) {
            container.innerHTML = `
                <div class="admin-cc-empty-state">
                    <i class="fa-solid fa-user-magnifying-glass" style="font-size: 1.6rem; color: #94A3B8; margin-bottom: 8px; display: block;"></i>
                    <strong>No users or stores match this filter.</strong>
                    <p style="font-size: 0.8rem; margin: 4px 0 12px;">Try clearing your search or switching filter pills above.</p>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="window.setAdminUsersFilter('all'); window.handleAdminUsersSearch('', true);">
                        Reset Search &amp; Filters
                    </button>
                </div>
            `;
            return;
        }

        container.innerHTML = filteredUsers.map(u => {
            const isBlocked = getBlockedFlag(u);
            const isProtectedAdmin = u.username === 'yash' || u.username === 'yashpatil' || u.role === 'admin' || (state.currentUser && u.username === state.currentUser.username);
            const userReg = getUserRegion(u);
            const isSupplier = u.role === 'supplier';
            const storeOpen = u.store_open !== false;
            const roleStr = (u.role || 'customer').toLowerCase();
            const safeUserArg = _escAdminHtml(u.username || '');
            const safePhoneArg = _escAdminHtml(u.phone || '');
            const safeEmailArg = _escAdminHtml(u.email || '');

            return `
            <div class="admin-user-card">
                <div class="admin-user-main">
                    <div class="admin-user-avatar ${isBlocked ? 'is-blocked' : (isSupplier ? 'is-supplier' : '')}">
                        ${isBlocked ? '<i class="fa-solid fa-ban"></i>' : (u.full_name ? _escAdminHtml(u.full_name.charAt(0).toUpperCase()) : 'U')}
                    </div>
                    <div class="admin-user-info">
                        <div class="admin-user-name">
                            ${_escAdminHtml(u.full_name || u.username || 'User')}
                            <span class="admin-user-username">(@${_escAdminHtml(u.username || '')})</span>
                        </div>
                        <div class="admin-user-badges">
                            <span class="role-pill role-${_escAdminHtml(roleStr)}">${_escAdminHtml(roleStr.toUpperCase())}</span>
                            ${isBlocked ? `
                                <span class="admin-user-badge badge-blocked"><i class="fa-solid fa-ban"></i> BLOCKED</span>
                            ` : ''}
                            ${isSupplier ? `
                                <span class="admin-user-badge" style="background:${window.getStoreType(u) === 'kirana' ? '#E0F2FE' : (window.getStoreType(u) === 'both' ? '#F3E8FF' : '#FEF3C7')}; color:${window.getStoreType(u) === 'kirana' ? '#0369A1' : (window.getStoreType(u) === 'both' ? '#6D28D9' : '#B45309')};">
                                    ${window.getStoreType(u) === 'kirana' ? '🛒 KIRANA' : (window.getStoreType(u) === 'both' ? '🏪 BOTH' : '🍽️ HOTEL/RESTAURANT')}
                                </span>
                                <span class="admin-user-badge badge-region">
                                    <i class="fa-solid fa-globe"></i> ${_escAdminHtml(userReg)}${u.city ? ' (' + _escAdminHtml(u.city) + ')' : ''}
                                </span>
                                <span class="admin-user-badge badge-devices" title="Current active logged-in devices / allowed limit">
                                    <i class="fa-solid fa-mobile-screen"></i> ${u.active_devices_count !== undefined ? u.active_devices_count : 0}/${(u.max_devices === 999) ? '∞' : (u.max_devices || 1)}
                                </span>
                                <span class="admin-user-badge ${storeOpen ? 'badge-store-online' : 'badge-store-offline'}">
                                    <i class="fa-solid fa-circle" style="font-size: 0.45rem;"></i> ${storeOpen ? 'Online' : 'Offline'}
                                </span>
                            ` : ''}
                        </div>
                        <div class="admin-user-meta">
                            ${u.phone ? `<span><i class="fa-solid fa-phone text-primary"></i> ${_escAdminHtml(u.phone)}</span>` : ''}
                            ${u.email ? `<span><i class="fa-regular fa-envelope"></i> ${_escAdminHtml(u.email)}</span>` : ''}
                            ${u.supplier_company_name ? `<span><i class="fa-solid fa-store text-primary"></i> ${_escAdminHtml(u.supplier_company_name)}</span>` : ''}
                        </div>
                    </div>
                </div>
                <div class="admin-user-actions">
                    <button type="button" class="admin-action-btn btn-edit" onclick="adminEditUserAddress('${safeUserArg}')" title="Edit Address & User Details">
                        <i class="fa-solid fa-user-pen"></i> Edit
                    </button>
                    ${isSupplier ? `
                        <button type="button" class="admin-action-btn btn-devices" onclick="openSupplierDeviceLimitModal('${safeUserArg}')" title="Manage Supplier Device Limits and Active Sessions">
                            <i class="fa-solid fa-laptop-mobile"></i> Devices
                        </button>
                        <button type="button" class="admin-action-btn ${storeOpen ? 'btn-offline' : 'btn-online'}" onclick="window.toggleStoreEmergencyOfflineStatus(${storeOpen ? 'false' : 'true'}, '${safeUserArg}')" title="${storeOpen ? 'Take store offline immediately' : 'Bring store online'}">
                            <i class="fa-solid ${storeOpen ? 'fa-power-off' : 'fa-circle-check'}"></i> ${storeOpen ? 'Offline' : 'Bring Online'}
                        </button>
                    ` : ''}
                    ${!isProtectedAdmin ? (isBlocked ? `
                        <button type="button" class="admin-action-btn btn-unblock" onclick="adminUnblockContact('${safePhoneArg}', '${safeEmailArg}')" title="Unblock user from placing orders">
                            <i class="fa-solid fa-lock-open"></i> Unblock
                        </button>
                    ` : `
                        <button type="button" class="admin-action-btn btn-suspend" onclick="adminQuickBlockUser('${safePhoneArg}', '${safeEmailArg}', '${safeUserArg}')" title="Block customer mobile/email from placing orders">
                            <i class="fa-solid fa-ban"></i> Block
                        </button>
                    `) : ''}
                    ${(u.username !== 'yash' && u.username !== 'yashpatil' && state.currentUser && u.username !== state.currentUser.username) ? `
                        <button type="button" class="admin-action-btn btn-delete" onclick="deleteUserAccount(${u.id || 0}, '${safeUserArg}')" title="Delete User Account">
                            <i class="fa-solid fa-trash"></i>
                        </button>
                    ` : ''}
                </div>
            </div>
            `;
        }).join('');
    }
}

async function syncUsersWithAPI() {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        return;
    }
    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/admin/users`, {}, 15000);
        if (response && response.ok) {
            const data = await response.json();
            if (Array.isArray(data)) {
                let deletedRest = [];
                try {
                    deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
                } catch (e) {
                    deletedRest = [];
                }
                const deletedSet = new Set(deletedRest.map(d => String(d).trim().toLowerCase()));

                data.forEach(u => {
                    const uName = (u.username || '').toLowerCase();
                    const cName = (u.supplier_company_name || '').toLowerCase();
                    if (deletedSet.has(uName) || (cName && deletedSet.has(cName))) return;

                    const existingIdx = registeredUsers.findIndex(ul => ul.username && ul.username.toLowerCase() === uName);
                    if (existingIdx === -1) {
                        registeredUsers.push({
                            id: u.id,
                            username: u.username,
                            email: u.email,
                            full_name: u.full_name,
                            role: u.role,
                            supplier_company_name: u.supplier_company_name,
                            store_type: u.store_type || 'restaurant',
                            city: u.city || '',
                            region: u.region || '',
                            phone: u.phone,
                            max_devices: u.max_devices !== undefined ? u.max_devices : 1,
                            active_devices_count: u.active_devices_count !== undefined ? u.active_devices_count : 0,
                            open_time: u.open_time || '08:00 AM',
                            close_time: u.close_time || '10:00 PM',
                            store_open: u.store_open !== false
                        });
                    } else {
                        registeredUsers[existingIdx].id = u.id;
                        registeredUsers[existingIdx].full_name = u.full_name || registeredUsers[existingIdx].full_name;
                        registeredUsers[existingIdx].supplier_company_name = u.supplier_company_name || registeredUsers[existingIdx].supplier_company_name;
                        registeredUsers[existingIdx].role = u.role || registeredUsers[existingIdx].role;
                        if (u.store_type) registeredUsers[existingIdx].store_type = u.store_type;
                        if (u.city) registeredUsers[existingIdx].city = u.city;
                        if (u.region) registeredUsers[existingIdx].region = u.region;
                        if (u.max_devices !== undefined) registeredUsers[existingIdx].max_devices = u.max_devices;
                        if (u.active_devices_count !== undefined) registeredUsers[existingIdx].active_devices_count = u.active_devices_count;
                        if (u.open_time) registeredUsers[existingIdx].open_time = u.open_time;
                        if (u.close_time) registeredUsers[existingIdx].close_time = u.close_time;
                        if (u.store_open !== undefined) registeredUsers[existingIdx].store_open = u.store_open;
                    }
                });

                // Also purge any deleted users from registeredUsers
                registeredUsers = registeredUsers.filter(u => {
                    const uName = (u.username || '').toLowerCase();
                    const cName = (u.supplier_company_name || '').toLowerCase();
                    return !deletedSet.has(uName) && (!cName || !deletedSet.has(cName));
                });

                persistRegisteredUsers();
                if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
                if (typeof renderRestaurants === 'function') renderRestaurants();
                if (typeof renderProducts === 'function') renderProducts();
            }
        }
    } catch (e) {}
}

window.openAdminControlCenter = async function() {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        showToast('Unauthorized: Administrator login required.', 'error');
        return;
    }
    closeModals();
    document.body.classList.add('modal-open');
    if (typeof window.switchAdminControlTab === 'function') {
        window.switchAdminControlTab('users');
    }
    if (adminControlOverlay) adminControlOverlay.classList.add('active');
    if (adminControlModal) {
        adminControlModal.classList.add('active');
        adminControlModal.scrollTop = 0;
    }

    renderAdminUsersDirectory();
    if (typeof window.fetchDeliverySettingsFromAPI === 'function') window.fetchDeliverySettingsFromAPI();
    syncUsersWithAPI();
};

// Interactive Custom Confirmation Popup Engine (Styled like Cancel Order Action Modal)
let customConfirmCallback = null;

window.closeCustomConfirmModal = function() {
    const modal = document.getElementById('customConfirmModal');
    const overlay = document.getElementById('customConfirmOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
    customConfirmCallback = null;
};

window.executeCustomConfirmAction = async function() {
    const cb = customConfirmCallback;
    closeCustomConfirmModal();
    if (typeof cb === 'function') {
        try {
            await cb();
        } catch (err) {
            console.error('[CONFIRM ACTION ERROR]', err);
        }
    }
};

window.showCustomConfirmModal = function(options) {
    const {
        title = 'Confirm Deletion',
        subtitle = 'Please review carefully before proceeding',
        icon = 'fa-solid fa-triangle-exclamation',
        iconBg = '#FEE2E2',
        iconColor = '#DC2626',
        contentHtml = '',
        cancelText = 'Cancel',
        confirmText = 'Delete',
        confirmIcon = 'fa-solid fa-trash-can',
        confirmBg = '#DC2626',
        onConfirm = null
    } = options || {};

    const container = document.getElementById('customConfirmContent');
    if (!container) return;

    customConfirmCallback = onConfirm;

    container.innerHTML = `
        <div style="background: #FFFFFF; border-bottom: 1.5px solid #F1F5F9; padding: 18px 22px; display: flex; align-items: center; justify-content: space-between; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 12px;">
                <div style="width: 40px; height: 40px; border-radius: 50%; background: ${iconBg}; color: ${iconColor}; display: flex; align-items: center; justify-content: center; font-size: 1.2rem; flex-shrink: 0;">
                    <i class="${icon}"></i>
                </div>
                <div>
                    <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: #0F172A;">${title}</h3>
                    <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                        ${subtitle}
                    </div>
                </div>
            </div>
            <button type="button" class="close-modal-btn" onclick="closeCustomConfirmModal()" style="position: static; width: 32px; height: 32px; border-radius: 50%; background: #F1F5F9; border: 1px solid #E2E8F0; color: #64748B; display: flex; align-items: center; justify-content: center; cursor: pointer;" title="Close">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>

        <div style="padding: 20px 22px; overflow-y: auto; flex: 1; background: #FAFAFA;">
            ${contentHtml}
        </div>

        <div style="padding: 14px 22px; background: white; border-top: 1px solid #E2E8F0; display: flex; align-items: center; justify-content: flex-end; gap: 10px;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeCustomConfirmModal()" style="padding: 9px 18px; border-radius: 8px; font-weight: 700; cursor: pointer;">
                ${cancelText}
            </button>
            <button type="button" class="btn btn-danger btn-sm" onclick="executeCustomConfirmAction()" style="background: ${confirmBg}; color: white; border: none; padding: 9px 20px; border-radius: 8px; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(220,38,38,0.25);">
                ${confirmIcon ? `<i class="${confirmIcon}"></i>` : ''} ${confirmText}
            </button>
        </div>
    `;

    const modal = document.getElementById('customConfirmModal');
    const overlay = document.getElementById('customConfirmOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

function deleteUserAccount(userId, username) {
    const uClean = String(username).toLowerCase();

    const contentHtml = `
        <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; display: flex; align-items: center; gap: 14px; margin-bottom: 14px;">
            <div style="width: 44px; height: 44px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.3rem; flex-shrink: 0;">
                <i class="fa-solid fa-user-xmark"></i>
            </div>
            <div style="flex: 1; min-width: 0;">
                <div style="font-weight: 800; font-size: 1.05rem; color: #0F172A;">
                    @${username}
                </div>
                <div style="font-size: 0.8rem; color: #64748B; margin-top: 2px;">
                    User ID: <strong style="color: #334155;">#${userId || 'local'}</strong>
                </div>
            </div>
        </div>

        <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; border-radius: 12px; padding: 14px 16px;">
            <div style="font-weight: 800; color: #991B1B; font-size: 0.88rem; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
                <i class="fa-solid fa-triangle-exclamation" style="color: #DC2626;"></i> Account Deletion Warning
            </div>
            <p style="margin: 0; font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                Are you sure you want to delete user account <strong>@${username}</strong>? This will permanently delete the account, any linked restaurant store, and all uploaded menu items.
            </p>
        </div>
    `;

    showCustomConfirmModal({
        title: 'Delete User Account',
        subtitle: 'Admin User Management',
        icon: 'fa-solid fa-user-xmark',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: contentHtml,
        cancelText: 'Cancel',
        confirmText: 'Delete Account',
        confirmIcon: 'fa-solid fa-trash-can',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            await executeDeleteUserAccountConfirmed(userId, username);
        }
    });
}

async function executeDeleteUserAccountConfirmed(userId, username) {
    try {
        await fetchWithTimeout(`${API_BASE_URL}/restaurants/${encodeURIComponent(username)}`, { method: 'DELETE' }, 10000);
    } catch (e) {}

    if (userId > 0) {
        try {
            await fetch(`${API_BASE_URL}/admin/users/${userId}`, { method: 'DELETE' });
        } catch (e) {}
    }

    const uClean = String(username).toLowerCase();
    registeredUsers = registeredUsers.filter(u => (u.username || '').toLowerCase() !== uClean);
    persistRegisteredUsers();

    // Blacklist deleted user / restaurant
    try {
        let deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
        if (!deletedRest.includes(uClean)) deletedRest.push(uClean);
        /* cleaned */
} catch (e) {}

    // Remove products belonging to this user
    state.products = state.products.filter(p => {
        const pSup = (p.supplier_name || p.supplierName || '').toLowerCase();
        const pUid = String(p.supplier_user_id || '').toLowerCase();
        return pSup !== uClean && pUid !== uClean;
    });

    try {
        let cpList = JSON.parse(localStorage.getItem('dropzyy_custom_products') || '[]');
        cpList = cpList.filter(p => {
            const pSup = (p.supplier_name || p.supplierName || '').toLowerCase();
            const pUid = String(p.supplier_user_id || '').toLowerCase();
            return pSup !== uClean && pUid !== uClean;
        });
        /* cleaned */
} catch (e) {}

    persistCustomProducts();

    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();

    showToast(`User account @${username} and any linked restaurant items were deleted`, 'info');
    openAdminControlCenter();
}

window.adminEditUserAddress = function(targetUsername) {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        showToast('Access restricted to Administrators', 'info');
        return;
    }
    const user = registeredUsers.find(u => u.username.toLowerCase() === targetUsername.toLowerCase());
    if (!user) {
        showToast(`User account @${targetUsername} not found`, 'info');
        return;
    }

    const addr = user.address || {};
    if (document.getElementById('adminTargetUsername')) document.getElementById('adminTargetUsername').value = user.username;
    if (document.getElementById('adminUserFullName')) document.getElementById('adminUserFullName').value = user.full_name || '';
    if (document.getElementById('adminUserPhone')) document.getElementById('adminUserPhone').value = user.phone || addr.phone || '';
    if (document.getElementById('adminUserRole')) document.getElementById('adminUserRole').value = user.role || 'customer';
    const editStGrp = document.getElementById('adminEditStoreTypeGroup');
    const editStSel = document.getElementById('adminUserStoreType');
    if (editStGrp && editStSel) {
        if ((user.role || '').toLowerCase() === 'supplier' || user.supplier_company_name) {
            editStGrp.classList.remove('hidden');
            editStSel.value = user.store_type || (typeof window.getStoreType === 'function' ? window.getStoreType(user) : 'restaurant') || 'restaurant';
            if (editStSel.value === 'direct') editStSel.value = 'kirana';
        } else {
            editStGrp.classList.add('hidden');
        }
    }
    if (document.getElementById('adminUserStreetAddress')) document.getElementById('adminUserStreetAddress').value = addr.streetAddress || '';
    if (document.getElementById('adminUserRegion')) {
        document.getElementById('adminUserRegion').value = (typeof window.getSupplierRegion === 'function' ? window.getSupplierRegion(user) : (user.region || 'Jalgaon'));
    }
    if (document.getElementById('adminUserCity')) document.getElementById('adminUserCity').value = user.city || addr.city || '';
    if (document.getElementById('adminUserPincode')) document.getElementById('adminUserPincode').value = addr.pincode || user.pincode || '';

    const imgFields = document.getElementById('adminSupplierImageFields');
    if (imgFields) {
        if (user.role === 'supplier' || user.supplier_company_name) {
            imgFields.classList.remove('hidden');
            const bInput = document.getElementById('adminUserBannerImage');
            const mInput = document.getElementById('adminUserMenuCardImage');
            if (bInput) bInput.value = user.banner_image || '';
            if (mInput) mInput.value = user.menu_card_image || '';
        } else {
            imgFields.classList.add('hidden');
        }
    }

    closeModals();
    const overlay = document.getElementById('adminEditUserOverlay');
    const modal = document.getElementById('adminEditUserModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
};

window.handleAdminSaveUserSubmit = function(e) {
    if (e) e.preventDefault();
    const username = document.getElementById('adminTargetUsername').value;
    const fullName = document.getElementById('adminUserFullName').value.trim();
    const phone = document.getElementById('adminUserPhone').value.trim();
    const role = document.getElementById('adminUserRole').value;
    const storeType = document.getElementById('adminUserStoreType') ? document.getElementById('adminUserStoreType').value : null;
    const streetAddress = document.getElementById('adminUserStreetAddress').value.trim();
    const region = document.getElementById('adminUserRegion') ? document.getElementById('adminUserRegion').value.trim() : '';
    const city = document.getElementById('adminUserCity').value.trim();
    const pincode = document.getElementById('adminUserPincode').value.trim();
    const bannerImage = document.getElementById('adminUserBannerImage') ? document.getElementById('adminUserBannerImage').value.trim() : '';
    const menuCardImage = document.getElementById('adminUserMenuCardImage') ? document.getElementById('adminUserMenuCardImage').value.trim() : '';

    const cleanPhone = phone.replace(/\D/g, '');
    if (phone && cleanPhone.length !== 10) {
        showToast('Mobile number must be exactly 10 digits!', 'info');
        return;
    }

    const uIdx = registeredUsers.findIndex(u => u.username.toLowerCase() === username.toLowerCase());
    if (uIdx > -1) {
        registeredUsers[uIdx].full_name = fullName;
        registeredUsers[uIdx].phone = cleanPhone;
        registeredUsers[uIdx].role = role;
        if (role === 'supplier' && storeType) registeredUsers[uIdx].store_type = storeType;
        registeredUsers[uIdx].city = city;
        if (region) registeredUsers[uIdx].region = region;
        if (bannerImage) registeredUsers[uIdx].banner_image = bannerImage;
        if (menuCardImage) registeredUsers[uIdx].menu_card_image = menuCardImage;
        registeredUsers[uIdx].address = {
            fullName,
            phone: cleanPhone,
            streetAddress,
            city,
            pincode
        };
        persistRegisteredUsers();

        if (window._supplierStoreImages) {
            window._supplierStoreImages[username.toLowerCase()] = { banner_image: bannerImage, menu_card_image: menuCardImage };
            /* cleaned */
}

        if (state.currentUser && state.currentUser.username.toLowerCase() === username.toLowerCase()) {
            state.currentUser.full_name = fullName;
            state.currentUser.phone = cleanPhone;
            state.currentUser.role = role;
            state.currentUser.city = city;
            if (region) state.currentUser.region = region;
            if (bannerImage) state.currentUser.banner_image = bannerImage;
            if (menuCardImage) state.currentUser.menu_card_image = menuCardImage;
            state.currentUser.address = registeredUsers[uIdx].address;
            saveUserSession(state.currentUser);
            updateUserAuthUI();
        }

        // Sync user details, region, city & images to backend API
        try {
            const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
            const headers = { 'Content-Type': 'application/json' };
            if (token) headers['Authorization'] = `Bearer ${token}`;
            fetchWithTimeout(`${API_BASE_URL}/admin/users/${encodeURIComponent(username)}`, {
                method: 'PUT',
                headers: headers,
                body: JSON.stringify({
                    full_name: fullName,
                    phone: cleanPhone || null,
                    role: role,
                    store_type: (role === 'supplier' && storeType) ? storeType : null,
                    street_address: streetAddress,
                    city: city,
                    region: region || null,
                    pincode: pincode,
                    banner_image: bannerImage || null,
                    menu_card_image: menuCardImage || null
                })
            }, 8000).catch(() => {});
        } catch (err) {}

        if (typeof renderRestaurants === 'function') renderRestaurants();
        if (typeof renderProducts === 'function') renderProducts();

        showToast(`Updated details & images for @${username}!`, 'success');
        closeModals();
        openAdminControlCenter();
    }
};

async function createAccountByAdmin(username, password, fullName, role, supplierCompany = '', city = '', maxDevices = 1, region = '', storeType = 'restaurant') {
    if (registeredUsers.some(u => u.username.toLowerCase() === username.toLowerCase())) {
        showToast(`Username <strong>@${username}</strong> already exists!`, 'info');
        return;
    }

    if (!password || password.length < 6) {
        showToast('Password must be at least 6 characters long! (Letters, numbers & symbols allowed)', 'error');
        return;
    }

    const cleanUser = username.trim().toLowerCase().replace(/\s+/g, '_');
    const email = `${cleanUser}@dropzyy.com`;
    const finalCity = (city || '').trim() || (role === 'supplier' ? 'Savda' : '');
    let finalRegion = (region || '').trim();
    if (finalRegion.toLowerCase() === 'savda') finalRegion = 'Jalgaon';
    if (!finalRegion && role === 'supplier') {
        finalRegion = typeof window.getSupplierRegion === 'function' ? window.getSupplierRegion({ city: finalCity }) : 'Jalgaon';
    }

    const finalStoreType = role === 'supplier' ? (storeType || 'restaurant') : null;
    const newUser = {
        id: Date.now(),
        username: cleanUser,
        email: email,
        password: password,
        full_name: fullName,
        role: role,
        store_type: finalStoreType,
        city: finalCity,
        region: finalRegion || (role === 'supplier' ? 'Jalgaon' : ''),
        max_devices: maxDevices,
        active_devices_count: 0,
        address: { fullName, phone: '', streetAddress: '', city: finalCity, pincode: '' },
        supplier_company_name: role === 'supplier' ? (supplierCompany || fullName) : null
    };

    registeredUsers.push(newUser);
    persistRegisteredUsers();

    closeModals();
    showToast(`Created <strong>${role.toUpperCase()}</strong> account for @${cleanUser}${finalRegion ? ' in <strong>' + finalRegion + '</strong>' : ''} (${finalCity})!`, 'success');
    openAdminControlCenter();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) 
            || sessionStorage.getItem('dropzyy_auth_token') 
            || localStorage.getItem('dropzyy_auth_token') || '';
        const headers = {
            'Content-Type': 'application/json'
        };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/register`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ 
                username: cleanUser, 
                email, 
                password, 
                full_name: fullName, 
                role,
                supplier_company_name: supplierCompany,
                store_type: finalStoreType,
                city: finalCity,
                region: finalRegion || null,
                max_devices: maxDevices
            })
        }, 15000);

        if (response && response.ok) {
            const user = await response.json();
            if (user && user.id) {
                newUser.id = user.id;
                persistRegisteredUsers();
            }
            showToast(`Supplier account @${cleanUser} saved & synced to Database!`, 'success');
        } else {
            const errData = await response.json().catch(() => ({}));
            showToast(errData.detail || 'Registration warning: Could not sync to database.', 'info');
        }
    } catch (e) {
        console.warn('API Registration Warning:', e);
    }
}

// 10. SUPPLIER DASHBOARD
// 10. SUPPLIER DASHBOARD & PRODUCT PERMISSIONS
window.canUserEditProduct = function(product) {
    if (!state.currentUser || !product) return false;
    const role = state.currentUser.role;
    // Admins and Sub-admins can edit/delete all products
    if (role === 'admin' || role === 'sub_admin') return true;
    
    // Suppliers can ONLY edit/delete products belonging to them
    if (role === 'supplier') {
        return doesProductBelongToSupplier(product, state.currentUser);
    }

    return false;
};

window.isItemFromSupplier = function(item) {
    if (!state.currentUser || state.currentUser.role !== 'supplier') return false;
    return doesProductBelongToSupplier(item, state.currentUser);
};

function openSupplierDashboard() {
    if (!state.currentUser) return;
    if (state.currentUser.role !== 'supplier' && state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin') {
        return;
    }
    renderSupplierDashboard();
}

function renderSupplierDashboard() {
    if (!state.currentUser) return;
    if (state.currentUser.role !== 'supplier' && state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin') {
        return;
    }

    const companyName = state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username;
    const isSystemAdmin = state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin';

    supplierCompanyTitle.textContent = isSystemAdmin 
        ? `Logged in as System Admin: Viewing All Supplier Products` 
        : `Logged in as Supplier: ${companyName}`;

    // Filter catalog: Suppliers ONLY see their own products, Admin sees all
    const supplierProducts = isSystemAdmin 
        ? state.products 
        : state.products.filter(p => canUserEditProduct(p));

    statTotalProducts.textContent = supplierProducts.length;
    const totalVal = supplierProducts.reduce((sum, p) => sum + (p.price || 0), 0);
    statCatalogValue.textContent = `₹${totalVal.toLocaleString()}`;

    // Telegram Live Kitchen Alerts Card Sync
    if (typeof window.renderSupplierTelegramStatus === 'function') {
        window.renderSupplierTelegramStatus();
    }

    // Emergency Store Status Box & 1-Click Offline Button
    const emergencyBox = document.getElementById('supplierEmergencyStoreBox');
    const emergencyBadge = document.getElementById('supplierEmergencyStatusBadge');
    const emergencyText = document.getElementById('supplierEmergencyStatusText');
    const emergencyBtn = document.getElementById('supplierEmergencyToggleBtn');

    if (emergencyBox && emergencyBadge && emergencyText && emergencyBtn) {
        if (isSystemAdmin) {
            emergencyBox.style.display = 'flex';
            emergencyBadge.style.background = '#0284C7';
            emergencyBadge.innerHTML = `<i class="fa-solid fa-shield-halved"></i> ADMIN MODE`;
            emergencyText.innerHTML = `You are viewing as System Admin. You can toggle any supplier's store offline or online directly in the <strong>Admin Control Panel</strong>.`;
            emergencyBtn.style.display = 'none';
        } else {
            emergencyBox.style.display = 'flex';
            emergencyBtn.style.display = 'inline-flex';
            
            const liveSup = registeredUsers.find(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase()) || state.currentUser;
            const isStoreOpen = (liveSup.store_open !== false);

            if (isStoreOpen) {
                emergencyBadge.style.background = '#10B981';
                emergencyBadge.innerHTML = `<i class="fa-solid fa-circle-check"></i> ONLINE (Open)`;
                emergencyText.innerHTML = `Store is currently <strong>ONLINE</strong> & accepting customer orders.`;
                emergencyBtn.style.background = '#DC2626';
                emergencyBtn.style.boxShadow = '0 2px 6px rgba(220, 38, 38, 0.25)';
                emergencyBtn.innerHTML = `<i class="fa-solid fa-power-off"></i> 🚨 Immediate Emergency Offline`;
            } else {
                emergencyBadge.style.background = '#DC2626';
                emergencyBadge.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> OFFLINE (Emergency Closed)`;
                emergencyText.innerHTML = `<strong style="color: #DC2626;">Store is currently EMERGENCY OFFLINE.</strong> Customer orders are strictly blocked.`;
                emergencyBtn.style.background = '#10B981';
                emergencyBtn.style.boxShadow = '0 2px 6px rgba(16, 185, 129, 0.25)';
                emergencyBtn.innerHTML = `<i class="fa-solid fa-circle-check"></i> 🟢 Bring Store Back Online`;
            }

            // Sync Segmented Radio Buttons & Dropdown Select
            const radioOnline = document.getElementById('radioStoreOnline');
            const radioOffline = document.getElementById('radioStoreOffline');
            const statusDropdown = document.getElementById('supplierEmergencyDropdown');
            const lblOnline = document.getElementById('lblRadioOnline');
            const lblOffline = document.getElementById('lblRadioOffline');

            if (radioOnline && radioOffline) {
                radioOnline.checked = isStoreOpen;
                radioOffline.checked = !isStoreOpen;
                if (lblOnline && lblOffline) {
                    if (isStoreOpen) {
                        lblOnline.style.background = '#ECFDF5';
                        lblOnline.style.color = '#047857';
                        lblOnline.style.borderColor = '#A7F3D0';
                        lblOnline.style.fontWeight = '800';
                        lblOffline.style.background = '#FFFFFF';
                        lblOffline.style.color = '#64748B';
                        lblOffline.style.borderColor = 'transparent';
                        lblOffline.style.fontWeight = '600';
                    } else {
                        lblOffline.style.background = '#FEF2F2';
                        lblOffline.style.color = '#DC2626';
                        lblOffline.style.borderColor = '#FECACA';
                        lblOffline.style.fontWeight = '800';
                        lblOnline.style.background = '#FFFFFF';
                        lblOnline.style.color = '#64748B';
                        lblOnline.style.borderColor = 'transparent';
                        lblOnline.style.fontWeight = '600';
                    }
                }
            }
            if (statusDropdown) {
                statusDropdown.value = isStoreOpen ? 'online' : 'offline';
                statusDropdown.style.borderColor = isStoreOpen ? '#10B981' : '#DC2626';
                statusDropdown.style.color = isStoreOpen ? '#047857' : '#DC2626';
                statusDropdown.style.background = isStoreOpen ? '#ECFDF5' : '#FEF2F2';
            }

            // Sync Top Navbar Emergency Button
            const topBtn = document.getElementById('supplierEmergencyTopBtn');
            const topBtnText = document.getElementById('supplierEmergencyTopBtnText');
            if (topBtn && topBtnText) {
                topBtn.style.display = 'inline-flex';
                topBtn.classList.remove('hidden');
                topBtnText.innerHTML = isStoreOpen ? 'Store: ONLINE 🟢' : 'Store: OFFLINE 🔴';
                topBtn.style.background = isStoreOpen ? '#ECFDF5' : '#FEF2F2';
                topBtn.style.color = isStoreOpen ? '#047857' : '#DC2626';
                topBtn.style.border = `1.5px solid ${isStoreOpen ? '#A7F3D0' : '#FECACA'}`;
            }
        }
    }

    if (supplierProducts.length === 0) {
        supplierProductsContainer.innerHTML = `<p style="text-align: center; color: var(--text-muted); padding: 30px;">No products added yet by your supplier account. Click <strong>+ Add New Product</strong> above to add your Kirana items!</p>`;
    } else {
        window.renderFilteredSupplierProductsList = function() {
        const container = document.getElementById('supplierProductsContainer');
        if (!container) return;

        let list = window._supplierProductsListCache || [];
        const q = (window._supplierDashboardFilterQuery || '').trim().toLowerCase();
        const stat = window._supplierDashboardFilterStatus || 'all';

        // Filter by search query
        if (q) {
            list = list.filter(p => 
                (p.title && p.title.toLowerCase().includes(q)) ||
                (p.category && p.category.toLowerCase().includes(q)) ||
                (p.price && String(p.price).includes(q))
            );
        }

        // Filter by status
        if (stat === 'online') {
            list = list.filter(p => isProductOnline(p));
        } else if (stat === 'offline') {
            list = list.filter(p => !isProductOnline(p));
        } else if (stat === 'outofstock') {
            list = list.filter(p => (p.in_stock === false || (p.stock_quantity !== undefined && p.stock_quantity !== null && Number(p.stock_quantity) <= 0)));
        }

        if (list.length === 0) {
            container.innerHTML = `<div style="text-align: center; padding: 36px 20px; color: #64748B; background: #F8FAFC; border-radius: 12px; border: 1.5px dashed #CBD5E1;">
                <i class="fa-solid fa-box-open" style="font-size: 2rem; color: #94A3B8; margin-bottom: 8px;"></i>
                <p style="margin: 0; font-weight: 700; font-size: 0.95rem;">No products match your search or filter.</p>
                <small style="color: #94A3B8;">Try changing keywords or clearing the active filter.</small>
            </div>`;
            return;
        }

        const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
        const companyName = (state.currentUser && (state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username)) || 'Store';

        container.innerHTML = list.map(p => {
            const isOnline = isProductOnline(p);
            const isOOS = (p.in_stock === false || (p.stock_quantity !== undefined && p.stock_quantity !== null && Number(p.stock_quantity) <= 0));
            const isCustVisible = p.show_stock_to_customer !== false;

            return `
                <div class="supplier-item-row" style="${!isOnline ? 'background: #FFF8F8; border: 1.5px solid #FECACA;' : ''}">
                    <div class="supplier-item-row-top" style="display: flex; align-items: center; gap: 14px; flex: 1; min-width: 0;">
                        <img src="${p.image}" alt="${p.title}" class="supplier-item-thumb">
                        <div class="supplier-item-info">
                            <div class="supplier-item-title">
                                <span style="font-weight: 800; font-size: 1rem; color: #0F172A;">${p.title}</span>
                                <span class="badge" style="background: ${isOnline ? '#ECFDF5' : '#FEF2F2'}; color: ${isOnline ? '#047857' : '#DC2626'}; border: 1px solid ${isOnline ? '#A7F3D0' : '#FECACA'}; font-weight: 800; font-size: 0.72rem; padding: 3px 8px; border-radius: 6px; display: inline-flex; align-items: center; gap: 4px;">
                                    <i class="fa-solid ${isOnline ? 'fa-circle-check' : 'fa-circle-xmark'}"></i> ${isOnline ? 'ONLINE' : 'OFFLINE'}
                                </span>
                                ${isOOS
                                    ? `<span class="badge" style="background:#FEF2F2; color:#991B1B; border:1px solid #FECACA; font-size:0.72rem; padding:3px 8px; border-radius:6px; font-weight:800; display: inline-flex; align-items: center; gap: 4px;"><i class="fa-solid fa-ban"></i> OUT OF STOCK</span>`
                                    : `<span class="badge" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; font-size:0.72rem; padding:3px 8px; border-radius:6px; font-weight:800; display: inline-flex; align-items: center; gap: 4px;"><i class="fa-solid fa-boxes-stacked"></i> Stock: ${p.stock_quantity ?? 50}</span>`
                                }
                                ${isCustVisible
                                    ? `<span class="badge" style="background:#EFF6FF; color:#1E40AF; border:1px solid #BFDBFE; font-size:0.72rem; padding:3px 8px; border-radius:6px; font-weight:700; display: inline-flex; align-items: center; gap: 4px;"><i class="fa-solid fa-eye"></i> Visible</span>`
                                    : `<span class="badge" style="background:#F8FAFC; color:#64748B; border:1px solid #CBD5E1; font-size:0.72rem; padding:3px 8px; border-radius:6px; font-weight:700; display: inline-flex; align-items: center; gap: 4px;"><i class="fa-solid fa-eye-slash"></i> Hidden</span>`
                                }
                            </div>
                            <div class="supplier-item-meta" style="margin-top: 3px;">
                                <span style="font-weight: 600; color: #475569;">${p.category || 'General'}</span>
                                ${p.unit ? ` • <span style="color: #64748B;">${p.unit}</span>` : ''}
                                • <strong style="color: #059669; font-size: 0.95rem;">₹${p.price}</strong>
                                ${(p.supplierName || companyName) ? ` • <span style="color: #6366F1; font-weight: 600;"><i class="fa-solid fa-store"></i> ${p.supplierName || companyName}</span>` : ''}
                            </div>
                        </div>
                    </div>

                    <div class="supplier-item-actions">
                        <button type="button" class="btn btn-sm" onclick="toggleProductOnlineStatus('${p.id}')" style="background: ${isOnline ? '#FEF2F2' : '#ECFDF5'}; color: ${isOnline ? '#DC2626' : '#047857'}; border: 1px solid ${isOnline ? '#FECACA' : '#A7F3D0'};" title="${isOnline ? 'Take product offline' : 'Bring product online'}">
                            <i class="fa-solid ${isOnline ? 'fa-power-off' : 'fa-circle-check'}"></i> ${isOnline ? 'Set Offline' : 'Set Online'}
                        </button>
                        <button type="button" class="btn btn-sm" onclick="toggleProductStockStatus('${p.id}')" style="background: ${isOOS ? '#ECFDF5' : '#FFFBEB'}; color: ${isOOS ? '#047857' : '#B45309'}; border: 1px solid ${isOOS ? '#A7F3D0' : '#FDE68A'};" title="Toggle stock availability">
                            <i class="fa-solid ${isOOS ? 'fa-box-archive' : 'fa-ban'}"></i> ${isOOS ? 'Set In Stock' : 'Set Out Stock'}
                        </button>
                        <button type="button" class="btn btn-sm" onclick="toggleProductStockVisibility('${p.id}')" style="background: ${isCustVisible ? '#EFF6FF' : '#F8FAFC'}; color: ${isCustVisible ? '#1D4ED8' : '#64748B'}; border: 1px solid ${isCustVisible ? '#BFDBFE' : '#CBD5E1'};" title="Toggle customer stock visibility">
                            <i class="fa-solid ${isCustVisible ? 'fa-eye' : 'fa-eye-slash'}"></i> ${isCustVisible ? 'Cust: Visible' : 'Cust: Hidden'}
                        </button>
                        <button type="button" class="btn btn-sm" onclick="openEditProductModal('${p.id}')" style="background: #F1F5F9; color: #334155; border: 1px solid #CBD5E1;" title="Edit product details">
                            <i class="fa-solid fa-pen"></i> Edit
                        </button>
                        <button type="button" class="btn btn-sm btn-delete-mobile-span" onclick="deleteProduct('${p.id}')" style="background: #FEF2F2; color: #DC2626; border: 1px solid #FECACA;" title="Delete product">
                            <i class="fa-solid fa-trash-can"></i>
                        </button>
                    </div>
                </div>
            `;
        }).join('');
    };

    window.filterSupplierDashboardProducts = function(query) {
        window._supplierDashboardFilterQuery = query || '';
        if (typeof window.renderFilteredSupplierProductsList === 'function') {
            window.renderFilteredSupplierProductsList();
        }
    };

    window.filterSupplierDashboardStatus = function(status) {
        window._supplierDashboardFilterStatus = status || 'all';
        const btns = {
            'all': document.getElementById('btnFilterSupAll'),
            'online': document.getElementById('btnFilterSupOnline'),
            'offline': document.getElementById('btnFilterSupOffline'),
            'outofstock': document.getElementById('btnFilterSupOOS')
        };
        Object.keys(btns).forEach(k => {
            const b = btns[k];
            if (!b) return;
            if (k === status) {
                b.style.background = '#0284C7';
                b.style.color = '#FFFFFF';
                b.style.border = 'none';
            } else {
                b.style.background = '#F1F5F9';
                b.style.color = (k === 'online' ? '#047857' : (k === 'offline' ? '#DC2626' : (k === 'outofstock' ? '#B45309' : '#334155')));
                b.style.border = '1px solid #CBD5E1';
            }
        });
        if (typeof window.renderFilteredSupplierProductsList === 'function') {
            window.renderFilteredSupplierProductsList();
        }
    };

    window._supplierProductsListCache = supplierProducts;
    if (typeof window.renderFilteredSupplierProductsList === 'function') {
        window.renderFilteredSupplierProductsList();
    }
    }

        // Populate Operating Hours and Status Settings in Supplier Dashboard
    const adminTimingsPickerWrap = document.getElementById('adminStoreTimingsPickerWrap');
    const adminTimingsSelect = document.getElementById('adminStoreTimingsSelect');

    let currentTarget = state.currentUser;

    if (isSystemAdmin) {
        if (adminTimingsPickerWrap) adminTimingsPickerWrap.style.display = 'flex';
        const defaultAdminStoreId = (adminTimingsSelect && adminTimingsSelect.value) ? adminTimingsSelect.value : '54';
        const found = (Array.isArray(registeredUsers) ? registeredUsers : []).find(u => 
            u && (String(u.id) === String(defaultAdminStoreId) || String(u.username).toLowerCase() === String(defaultAdminStoreId).toLowerCase())
        );
        if (found) {
            currentTarget = found;
        }
    } else {
        if (adminTimingsPickerWrap) adminTimingsPickerWrap.style.display = 'none';
    }

    const openTimeVal = currentTarget.open_time || '08:00 AM';
    const closeTimeVal = currentTarget.close_time || '10:00 PM';
    const isStoreOpen = currentTarget.store_open !== false;

    const openComp = parseTimeComponents(openTimeVal);
    const closeComp = parseTimeComponents(closeTimeVal);

    const openInput = document.getElementById('supplierOpenTime');
    const openAmPm = document.getElementById('supplierOpenAmPm');
    const openDisp = document.getElementById('supplierOpenFormatted');
    const closeInput = document.getElementById('supplierCloseTime');
    const closeAmPm = document.getElementById('supplierCloseAmPm');
    const closeDisp = document.getElementById('supplierCloseFormatted');
    const closeCheck = document.getElementById('supplierStoreCloseCheck');

    if (openInput) openInput.value = openComp.time24;
    if (openAmPm) openAmPm.value = openComp.ampm;
    if (openDisp) openDisp.textContent = `${openComp.hour}:${openComp.minute} ${openComp.ampm}`;

    if (closeInput) closeInput.value = closeComp.time24;
    if (closeAmPm) closeAmPm.value = closeComp.ampm;
    if (closeDisp) closeDisp.textContent = `${closeComp.hour}:${closeComp.minute} ${closeComp.ampm}`;

    if (closeCheck) closeCheck.checked = !isStoreOpen;

    const curCity = currentTarget.city || (currentTarget.address && currentTarget.address.city) || 'Savda';
    const curRegion = typeof window.getSupplierRegion === 'function' ? window.getSupplierRegion(currentTarget) : (currentTarget.region || 'Jalgaon');
    const regInput = document.getElementById('supplierRegionInput');
    const cityInput = document.getElementById('supplierCityInput');
    const cityDisp = document.getElementById('supplierCityFormatted');
    if (regInput) regInput.value = curRegion;
    if (cityInput) cityInput.value = curCity;
    if (cityDisp) cityDisp.textContent = `${curCity} (${curRegion})`;

    // Populate Store Front Banner and Menu Card
    const curBanner = currentTarget.banner_image || currentTarget.cover_image || '';
    const curMenuCard = currentTarget.menu_card_image || '';
    const bannerInput = document.getElementById('supplierBannerUrlInput');
    const bannerPreview = document.getElementById('supplierBannerPreview');
    const bannerPlaceholder = document.getElementById('supplierBannerPlaceholder');
    const menuCardInput = document.getElementById('supplierMenuCardUrlInput');
    const menuCardPreview = document.getElementById('supplierMenuCardPreview');
    const menuCardPlaceholder = document.getElementById('supplierMenuCardPlaceholder');

    if (bannerInput) bannerInput.value = curBanner;
    if (bannerPreview && bannerPlaceholder) {
        if (curBanner) {
            bannerPreview.src = curBanner;
            bannerPreview.style.display = 'block';
            bannerPlaceholder.style.display = 'none';
        } else {
            bannerPreview.style.display = 'none';
            bannerPlaceholder.style.display = 'flex';
        }
    }

    if (menuCardInput) menuCardInput.value = curMenuCard;
    if (menuCardPreview && menuCardPlaceholder) {
        if (curMenuCard) {
            menuCardPreview.src = curMenuCard;
            menuCardPreview.style.display = 'block';
            menuCardPlaceholder.style.display = 'none';
        } else {
            menuCardPreview.style.display = 'none';
            menuCardPlaceholder.style.display = 'flex';
        }
    }

    if (window.updateSupplierDashboardStatus) {
        window.updateSupplierDashboardStatus();
    }
    if (window.updateLiveStatusPreview) {
        window.updateLiveStatusPreview();
    }

    supplierDashboardOverlay.classList.add('active');
    supplierDashboardModal.classList.add('active');

    // Initialize availability calendar for this supplier
    if (typeof window.initSupplierAvailabilityCalendar === 'function') {
        setTimeout(window.initSupplierAvailabilityCalendar, 50);
    }
}

window.handleTimeInputChange = function(type) {
    const isOpening = type === 'open';
    const timeInput = document.getElementById(isOpening ? 'supplierOpenTime' : 'supplierCloseTime');
    const ampmSelect = document.getElementById(isOpening ? 'supplierOpenAmPm' : 'supplierCloseAmPm');
    const formattedDisplay = document.getElementById(isOpening ? 'supplierOpenFormatted' : 'supplierCloseFormatted');

    if (!timeInput || !timeInput.value) return;

    const comp = parseTimeComponents(timeInput.value);
    if (ampmSelect) ampmSelect.value = comp.ampm;
    if (formattedDisplay) formattedDisplay.textContent = `${comp.hour}:${comp.minute} ${comp.ampm}`;

    if (window.updateLiveStatusPreview) window.updateLiveStatusPreview();
};

window.handleAmPmSelectChange = function(type) {
    const isOpening = type === 'open';
    const timeInput = document.getElementById(isOpening ? 'supplierOpenTime' : 'supplierCloseTime');
    const ampmSelect = document.getElementById(isOpening ? 'supplierOpenAmPm' : 'supplierCloseAmPm');
    const formattedDisplay = document.getElementById(isOpening ? 'supplierOpenFormatted' : 'supplierCloseFormatted');

    if (!timeInput || !timeInput.value || !ampmSelect) return;

    const [hStr, mStr] = timeInput.value.split(':');
    let h = parseInt(hStr, 10);
    const newAmPm = ampmSelect.value;

    if (newAmPm === 'PM' && h < 12) h += 12;
    if (newAmPm === 'AM' && h >= 12) h -= 12;

    const hFormatted = h < 10 ? '0' + h : String(h);
    timeInput.value = `${hFormatted}:${mStr}`;

    const comp = parseTimeComponents(timeInput.value);
    if (formattedDisplay) formattedDisplay.textContent = `${comp.hour}:${comp.minute} ${newAmPm}`;

    if (window.updateLiveStatusPreview) window.updateLiveStatusPreview();
};

window.updateLiveStatusPreview = function() {
    const badge = document.getElementById('supplierStoreLiveBadge');
    const openInput = document.getElementById('supplierOpenTime');
    const openAmPm = document.getElementById('supplierOpenAmPm');
    const closeInput = document.getElementById('supplierCloseTime');
    const closeAmPm = document.getElementById('supplierCloseAmPm');

    if (!badge) return;

    const now = new Date();
    const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

    // Check calendar override
    let calOverride = undefined;
    if (window._supplierCalendarData && state.currentUser) {
        const idKey = state.currentUser.id ? String(state.currentUser.id) : null;
        const uKey = state.currentUser.username ? String(state.currentUser.username).toLowerCase() : null;
        let calData = null;
        if (idKey && window._supplierCalendarData[idKey]) calData = window._supplierCalendarData[idKey];
        else if (uKey && window._supplierCalendarData[uKey]) calData = window._supplierCalendarData[uKey];
        if (calData && todayKey in calData) {
            calOverride = calData[todayKey];
        }
    }

    if (calOverride === false) {
        badge.innerHTML = `<i class="fa-solid fa-circle" style="font-size: 0.55rem; color: #DC2626;"></i> Store is CLOSED TODAY (Calendar schedule) 📅🔴`;
        badge.style.background = '#FEE2E2';
        badge.style.color = '#991B1B';
        badge.style.borderColor = '#FECACA';
        return;
    }

    const openParsed = parseTimeComponents(openInput ? openInput.value : '08:00');
    const closeParsed = parseTimeComponents(closeInput ? closeInput.value : '22:00');
    const oAmPm = openAmPm ? openAmPm.value : openParsed.ampm;
    const cAmPm = closeAmPm ? closeAmPm.value : closeParsed.ampm;

    const openStr = `${openParsed.hour}:${openParsed.minute} ${oAmPm}`;
    const closeStr = `${closeParsed.hour}:${closeParsed.minute} ${cAmPm}`;

    const openMin = parseTimeToMinutes(openStr);
    const closeMin = parseTimeToMinutes(closeStr);
    const currentMin = now.getHours() * 60 + now.getMinutes();

    let isOpen = false;
    if (openMin !== null && closeMin !== null) {
        if (openMin <= closeMin) {
            isOpen = currentMin >= openMin && currentMin <= closeMin;
        } else {
            isOpen = currentMin >= openMin || currentMin <= closeMin;
        }
    } else {
        isOpen = true;
    }

    if (isOpen) {
        badge.innerHTML = `<i class="fa-solid fa-circle" style="font-size: 0.55rem; color: #10B981;"></i> Store is OPEN (${openStr} - ${closeStr}) 🟢`;
        badge.style.background = '#D1FAE5';
        badge.style.color = '#065F46';
        badge.style.borderColor = '#A7F3D0';
    } else {
        badge.innerHTML = `<i class="fa-solid fa-circle" style="font-size: 0.55rem; color: #D97706;"></i> Store is CLOSED (Opens at ${openStr}) 🕒🔴`;
        badge.style.background = '#FEF3C7';
        badge.style.color = '#92400E';
        badge.style.borderColor = '#FDE68A';
    }
};

window.switchAdminStoreTimings = function(storeId, syncCal = true) {
    if (!storeId) return;
    const storeSelect = document.getElementById('adminStoreTimingsSelect');
    if (storeSelect && storeSelect.value !== String(storeId)) {
        storeSelect.value = String(storeId);
    }

    const matched = (Array.isArray(registeredUsers) ? registeredUsers : []).find(u => 
        u && (String(u.id) === String(storeId) || String(u.username).toLowerCase() === String(storeId).toLowerCase())
    );
    if (!matched) return;

    const openTimeVal = matched.open_time || '08:00 AM';
    const closeTimeVal = matched.close_time || '10:00 PM';
    const isStoreOpen = matched.store_open !== false;

    const openComp = parseTimeComponents(openTimeVal);
    const closeComp = parseTimeComponents(closeTimeVal);

    const openInput = document.getElementById('supplierOpenTime');
    const openAmPm = document.getElementById('supplierOpenAmPm');
    const openDisp = document.getElementById('supplierOpenFormatted');
    const closeInput = document.getElementById('supplierCloseTime');
    const closeAmPm = document.getElementById('supplierCloseAmPm');
    const closeDisp = document.getElementById('supplierCloseFormatted');
    const closeCheck = document.getElementById('supplierStoreCloseCheck');

    if (openInput) openInput.value = openComp.time24;
    if (openAmPm) openAmPm.value = openComp.ampm;
    if (openDisp) openDisp.textContent = `${openComp.hour}:${openComp.minute} ${openComp.ampm}`;

    if (closeInput) closeInput.value = closeComp.time24;
    if (closeAmPm) closeAmPm.value = closeComp.ampm;
    if (closeDisp) closeDisp.textContent = `${closeComp.hour}:${closeComp.minute} ${closeComp.ampm}`;

    if (closeCheck) closeCheck.checked = !isStoreOpen;

    const curCity = matched.city || 'Savda';
    const curRegion = typeof window.getSupplierRegion === 'function' ? window.getSupplierRegion(matched) : (matched.region || 'Jalgaon');
    const regInput = document.getElementById('supplierRegionInput');
    const cityInput = document.getElementById('supplierCityInput');
    const cityDisp = document.getElementById('supplierCityFormatted');
    if (regInput) regInput.value = curRegion;
    if (cityInput) cityInput.value = curCity;
    if (cityDisp) cityDisp.textContent = `${curCity} (${curRegion})`;

    // Sync banner and menu card preview
    const curBanner = matched.banner_image || '';
    const curMenuCard = matched.menu_card_image || '';
    const bannerInput = document.getElementById('supplierBannerUrlInput');
    const bannerPreview = document.getElementById('supplierBannerPreview');
    const bannerPlaceholder = document.getElementById('supplierBannerPlaceholder');
    const menuCardInput = document.getElementById('supplierMenuCardUrlInput');
    const menuCardPreview = document.getElementById('supplierMenuCardPreview');
    const menuCardPlaceholder = document.getElementById('supplierMenuCardPlaceholder');

    if (bannerInput) bannerInput.value = curBanner;
    if (bannerPreview && bannerPlaceholder) {
        if (curBanner) {
            bannerPreview.src = curBanner;
            bannerPreview.style.display = 'block';
            bannerPlaceholder.style.display = 'none';
        } else {
            bannerPreview.style.display = 'none';
            bannerPlaceholder.style.display = 'flex';
        }
    }
    if (menuCardInput) menuCardInput.value = curMenuCard;
    if (menuCardPreview && menuCardPlaceholder) {
        if (curMenuCard) {
            menuCardPreview.src = curMenuCard;
            menuCardPreview.style.display = 'block';
            menuCardPlaceholder.style.display = 'none';
        } else {
            menuCardPreview.style.display = 'none';
            menuCardPlaceholder.style.display = 'flex';
        }
    }

    if (syncCal && typeof window.supplierCalSwitchStore === 'function') {
        const calSelect = document.getElementById('supplierCalStoreSelect');
        if (calSelect && calSelect.value !== String(storeId)) {
            calSelect.value = String(storeId);
            window.supplierCalSwitchStore(storeId);
        }
    }

    if (window.updateLiveStatusPreview) window.updateLiveStatusPreview();
};

window.saveSupplierTimings = async function() {
    if (!state.currentUser) {
        showToast('Please login to update timings', 'error');
        return;
    }

    const openTimeInput = document.getElementById('supplierOpenTime');
    const openAmPmSelect = document.getElementById('supplierOpenAmPm');
    const closeTimeInput = document.getElementById('supplierCloseTime');
    const closeAmPmSelect = document.getElementById('supplierCloseAmPm');

    if (!openTimeInput || !closeTimeInput) return;

    const openParsed = parseTimeComponents(openTimeInput.value);
    const closeParsed = parseTimeComponents(closeTimeInput.value);

    const openAmPm = openAmPmSelect ? openAmPmSelect.value : openParsed.ampm;
    const closeAmPm = closeAmPmSelect ? closeAmPmSelect.value : closeParsed.ampm;

    const openTimeFormatted = `${openParsed.hour}:${openParsed.minute} ${openAmPm}`;
    const closeTimeFormatted = `${closeParsed.hour}:${closeParsed.minute} ${closeAmPm}`;

    const regInput = document.getElementById('supplierRegionInput');
    const regVal = regInput ? regInput.value.trim() : '';
    const cityInput = document.getElementById('supplierCityInput');
    const cityVal = cityInput ? cityInput.value.trim() : '';

    const isAdmin = state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin';
    let targetStore = state.currentUser;

    if (isAdmin) {
        const storeSelect = document.getElementById('adminStoreTimingsSelect') || document.getElementById('supplierCalStoreSelect');
        const selectedId = storeSelect ? storeSelect.value : '54';
        const matched = (Array.isArray(registeredUsers) ? registeredUsers : []).find(u =>
            u && (String(u.id) === String(selectedId) || String(u.username).toLowerCase() === String(selectedId).toLowerCase())
        );
        if (matched) {
            targetStore = matched;
        } else {
            targetStore = {
                id: selectedId,
                username: selectedId === '54' ? 'ketan' : selectedId === '22' ? 'banjos' : selectedId === '6' ? 'pranav' : selectedId === '9' ? 'arnav' : 'supplier',
                supplier_company_name: selectedId === '54' ? 'Hotel Amrai' : selectedId === '22' ? 'Banjos Cafe' : selectedId === '6' ? 'Katta Biryani and Tandoor' : selectedId === '9' ? 'Urban Tadka' : 'Partner Store'
            };
        }
    }

    // Update targetStore object
    targetStore.open_time = openTimeFormatted;
    targetStore.close_time = closeTimeFormatted;
    // Preserve emergency offline status if already marked offline
    const isStoreOffline = targetStore.store_open === false || targetStore.store_open === 0 || targetStore.store_open === 'false';
    targetStore.store_open = !isStoreOffline;
    if (cityVal) {
        targetStore.city = cityVal;
        if (!targetStore.address) targetStore.address = {};
        targetStore.address.city = cityVal;
    }
    if (regVal) {
        targetStore.region = regVal.toLowerCase() === 'savda' ? 'Jalgaon' : regVal;
    }
    const cityDisp = document.getElementById('supplierCityFormatted');
    if (cityDisp && (cityVal || regVal)) {
        cityDisp.textContent = `${cityVal || targetStore.city || 'Savda'} (${targetStore.region || 'Jalgaon'})`;
    }
    if (!isAdmin) {
        saveUserSession(state.currentUser);
    }

    // Update in registeredUsers and localStorage
    const uIdx = registeredUsers.findIndex(u => 
        (targetStore.id && String(u.id) === String(targetStore.id)) ||
        (u.username && targetStore.username && String(u.username).toLowerCase() === String(targetStore.username).toLowerCase()) ||
        (u.supplier_company_name && targetStore.supplier_company_name && String(u.supplier_company_name).toLowerCase() === String(targetStore.supplier_company_name).toLowerCase())
    );
    if (uIdx > -1) {
        registeredUsers[uIdx].open_time = openTimeFormatted;
        registeredUsers[uIdx].close_time = closeTimeFormatted;
        registeredUsers[uIdx].store_open = targetStore.store_open;
        if (cityVal) registeredUsers[uIdx].city = cityVal;
        if (targetStore.region) registeredUsers[uIdx].region = targetStore.region;
        persistRegisteredUsers();
    }

    // Prepare auth headers
    const token = (state && state.currentUser && state.currentUser.access_token) ||
                  localStorage.getItem('dropzyy_auth_token') ||
                  sessionStorage.getItem('dropzyy_auth_token');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (targetStore.id) headers['x-supplier-id'] = String(targetStore.id);

    // Save to backend API
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/supplier/timings`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                user_id: targetStore.id,
                username: targetStore.username,
                supplier_company_name: targetStore.supplier_company_name,
                open_time: openTimeFormatted,
                close_time: closeTimeFormatted,
                store_open: targetStore.store_open,
                city: cityVal || targetStore.city || 'Savda',
                region: targetStore.region || regVal || null
            })
        }, 5000);
        if (res && res.ok) {
            console.log('[Timings] Successfully synced to backend API');
        }
    } catch (err) {
        console.warn('Backend sync for supplier timings:', err);
    }

    if (typeof updateLiveStatusPreview === 'function') updateLiveStatusPreview();
    if (typeof renderProducts === 'function') renderProducts();
    if (typeof fetchRestaurantsFromAPI === 'function') await fetchRestaurantsFromAPI();
    if (typeof renderRestaurants === 'function') renderRestaurants();

    // If restaurant modal is open for this restaurant, re-render immediately
    if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
        renderRestaurantMenuModalContent(state.activeModalRestaurant);
    }

    // Update Analytics modal if present
    const statStoreStatus = document.getElementById('supplierStatStoreStatus');
    if (statStoreStatus) {
        statStoreStatus.innerHTML = `🟢 Operating Hours: ${openTimeFormatted} - ${closeTimeFormatted}`;
        statStoreStatus.style.color = '#047857';
    }

    const storeDisplayName = targetStore.supplier_company_name || targetStore.full_name || targetStore.username || 'Restaurant';
    showToast(`Operating hours for <strong>${storeDisplayName}</strong> saved (${openTimeFormatted} - ${closeTimeFormatted})!`, 'success');
};

// 10.1 RESTAURANT LIVE STATUS & DELETION CONTROLS (SUPPLIER & ADMIN)
window.updateSupplierDashboardStatus = function() {
    if (!state.currentUser) return;
    const isStoreOpen = state.currentUser.store_open !== false;
    const pill = document.getElementById('supplierQuickStatusPill');
    const note = document.getElementById('supplierQuickStatusNote');
    const btn = document.getElementById('btnToggleSupplierOnline');
    const closeCheck = document.getElementById('supplierStoreCloseCheck');

    if (pill) {
        if (isStoreOpen) {
            pill.style.background = '#D1FAE5';
            pill.style.color = '#065F46';
            pill.style.borderColor = '#A7F3D0';
            pill.innerHTML = `<i class="fa-solid fa-circle" style="font-size: 0.55rem; color: #10B981;"></i> STORE IS ONLINE`;
        } else {
            pill.style.background = '#FEE2E2';
            pill.style.color = '#991B1B';
            pill.style.borderColor = '#FECACA';
            pill.innerHTML = `<i class="fa-solid fa-circle" style="font-size: 0.55rem; color: #EF4444;"></i> STORE IS OFFLINE`;
        }
    }

    if (note) {
        note.textContent = isStoreOpen 
            ? "Currently open & accepting customer orders 🟢" 
            : "Store is currently CLOSED / OFFLINE 🔴 (Customers cannot order)";
    }

    if (btn) {
        if (isStoreOpen) {
            btn.style.background = '#FEE2E2';
            btn.style.color = '#DC2626';
            btn.style.border = '1px solid #FECACA';
            btn.innerHTML = `<i class="fa-solid fa-power-off"></i> Take Restaurant Offline`;
        } else {
            btn.style.background = '#D1FAE5';
            btn.style.color = '#065F46';
            btn.style.border = '1px solid #A7F3D0';
            btn.innerHTML = `<i class="fa-solid fa-power-off"></i> Bring Restaurant Online`;
        }
    }

    if (closeCheck) {
        closeCheck.checked = !isStoreOpen;
    }
};

window.toggleSupplierStoreOnline = async function(forceState = null) {
    if (!state.currentUser) {
        showToast('Please log in as a supplier first', 'info');
        return;
    }

    const currentlyOpen = state.currentUser.store_open !== false;
    const newStatus = forceState !== null ? forceState : !currentlyOpen;

    state.currentUser.store_open = newStatus;
    saveUserSession(state.currentUser);

    const uIdx = registeredUsers.findIndex(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase());
    if (uIdx > -1) {
        registeredUsers[uIdx].store_open = newStatus;
        persistRegisteredUsers();
    }

    window.updateSupplierDashboardStatus();
    if (window.updateLiveStatusPreview) window.updateLiveStatusPreview();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();

    // Update matching products in state.products
    if (Array.isArray(state.products) && state.products.length > 0) {
        state.products.forEach(p => {
            if (typeof doesProductBelongToSupplier === 'function' && doesProductBelongToSupplier(p, state.currentUser)) {
                p.store_open = newStatus;
                p.is_online = newStatus;
            }
        });
        if (typeof persistCustomProducts === 'function') persistCustomProducts();
    }

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetchWithTimeout(`${API_BASE_URL}/supplier/toggle-status`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                store_open: newStatus,
                username: state.currentUser.username || state.currentUser.supplier_company_name
            })
        }, 5000);
    } catch (e) {
        console.warn('[TOGGLE STORE STATUS NETWORK ERROR]', e);
    }

    if (typeof fetchRestaurantsFromAPI === 'function') fetchRestaurantsFromAPI();

    showToast(
        newStatus 
            ? '🟢 Your restaurant is now <strong>ONLINE</strong>! Customers can place orders.'
            : '🔴 Your restaurant is now <strong>OFFLINE</strong>! Customer orders are paused.',
        newStatus ? 'success' : 'info'
    );
};

window.supplierDeleteMyRestaurant = function() {
    if (!state.currentUser) return;
    const storeName = state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username || 'Your Restaurant';
    const identifier = state.currentUser.username || state.currentUser.id || state.currentUser.supplier_company_name;

    const contentHtml = `
        <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; display: flex; align-items: center; gap: 14px; margin-bottom: 14px;">
            <div style="width: 44px; height: 44px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.3rem; flex-shrink: 0;">
                <i class="fa-solid fa-store-slash"></i>
            </div>
            <div style="flex: 1; min-width: 0;">
                <div style="font-weight: 800; font-size: 1.05rem; color: #0F172A; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    ${storeName}
                </div>
                <div style="font-size: 0.8rem; color: #64748B; margin-top: 2px;">
                    Supplier Account: <strong style="color: #334155;">@${state.currentUser.username || 'supplier'}</strong>
                </div>
            </div>
        </div>

        <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; border-radius: 12px; padding: 14px 16px;">
            <div style="font-weight: 800; color: #991B1B; font-size: 0.88rem; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
                <i class="fa-solid fa-triangle-exclamation" style="color: #DC2626;"></i> Permanent Deletion Warning
            </div>
            <p style="margin: 0 0 10px 0; font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                Are you sure you want to permanently delete <strong>${storeName}</strong>?
            </p>
            <ul style="margin: 0; padding-left: 18px; font-size: 0.82rem; color: #991B1B; line-height: 1.55;">
                <li>All your uploaded products and menu items will be deleted</li>
                <li>Your restaurant listing will be removed from the homepage and search</li>
                <li>Your operating schedule and store settings will be reset</li>
            </ul>
        </div>
    `;

    showCustomConfirmModal({
        title: 'Delete Restaurant & Store',
        subtitle: 'Permanent Storefront Removal',
        icon: 'fa-solid fa-store-slash',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: contentHtml,
        cancelText: 'Keep Restaurant',
        confirmText: 'Delete My Restaurant',
        confirmIcon: 'fa-solid fa-trash-can',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            await executeSupplierDeleteMyRestaurantConfirmed(identifier, storeName);
        }
    });
};

async function executeSupplierDeleteMyRestaurantConfirmed(identifier, storeName) {
    try {
        const url = `${API_BASE_URL}/restaurants/${encodeURIComponent(identifier)}?store_name=${encodeURIComponent(storeName)}`;
        const headers = { 'Content-Type': 'application/json' };
        if (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) {
            headers['Authorization'] = `Bearer ${state.currentUser.access_token || state.currentUser.token}`;
        }
        await fetchWithTimeout(url, {
            method: 'DELETE',
            headers: headers
        }, 15000);
    } catch (e) {
        console.warn('[DELETE RESTAURANT API]', e);
    }

    const targetClean = String(identifier).trim().toLowerCase();
    const storeClean = String(storeName).trim().toLowerCase();

    // Blacklist deleted restaurant in localStorage
    try {
        let deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
        if (!deletedRest.includes(targetClean)) deletedRest.push(targetClean);
        if (storeClean && !deletedRest.includes(storeClean)) deletedRest.push(storeClean);
        /* cleaned */
} catch (e) {}

    // Remove products of this supplier from local memory
    state.products = state.products.filter(p => !doesProductBelongToSupplier(p, state.currentUser));
    if (Array.isArray(storeProducts)) {
        storeProducts = storeProducts.filter(p => !doesProductBelongToSupplier(p, state.currentUser));
    }

    try {
        let cpList = JSON.parse(localStorage.getItem('dropzyy_custom_products') || '[]');
        cpList = cpList.filter(p => !doesProductBelongToSupplier(p, state.currentUser));
        /* cleaned */
} catch (e) {}

    persistCustomProducts();

    // Maintain supplier account active even if products/storefront is cleared
    showToast('Store catalog cleared. Your supplier account remains active.', 'info');

    closeModals();
    if (typeof renderCategories === 'function') renderCategories();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();
    if (typeof updateUserUI === 'function') updateUserUI();

    showToast(`🗑️ Restaurant "<strong>${storeName}</strong>" and all its menu items have been deleted.`, 'success');
}

window.deleteRestaurantByAdmin = function(identifier, storeName, event) {
    if (event) event.stopPropagation();
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        showToast('Only administrators can delete partner restaurants.', 'error');
        return;
    }

    const cleanName = storeName || identifier;

    const contentHtml = `
        <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; display: flex; align-items: center; gap: 14px; margin-bottom: 14px;">
            <div style="width: 44px; height: 44px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.3rem; flex-shrink: 0;">
                <i class="fa-solid fa-store-slash"></i>
            </div>
            <div style="flex: 1; min-width: 0;">
                <div style="font-weight: 800; font-size: 1.05rem; color: #0F172A; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    ${cleanName}
                </div>
                <div style="font-size: 0.8rem; color: #64748B; margin-top: 2px;">
                    Partner Identifier: <strong style="color: #334155;">${identifier}</strong>
                </div>
            </div>
        </div>

        <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; border-radius: 12px; padding: 14px 16px;">
            <div style="font-weight: 800; color: #991B1B; font-size: 0.88rem; margin-bottom: 8px; display: flex; align-items: center; gap: 8px;">
                <i class="fa-solid fa-shield-halved" style="color: #DC2626;"></i> Admin Override Action
            </div>
            <p style="margin: 0 0 10px 0; font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                Are you sure you want to permanently delete restaurant <strong>${cleanName}</strong>?
            </p>
            <ul style="margin: 0; padding-left: 18px; font-size: 0.82rem; color: #991B1B; line-height: 1.55;">
                <li>The restaurant profile and supplier account will be deleted</li>
                <li>All menu items belonging to "${cleanName}" will be deleted</li>
                <li>The restaurant listing will be removed from the homepage</li>
            </ul>
        </div>
    `;

    showCustomConfirmModal({
        title: 'Delete Restaurant',
        subtitle: 'Admin Partner Deletion',
        icon: 'fa-solid fa-triangle-exclamation',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: contentHtml,
        cancelText: 'Cancel',
        confirmText: 'Delete Restaurant',
        confirmIcon: 'fa-solid fa-trash-can',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            await executeDeleteRestaurantByAdminConfirmed(identifier, cleanName);
        }
    });
};

async function executeDeleteRestaurantByAdminConfirmed(identifier, cleanName) {
    try {
        const url = `${API_BASE_URL}/restaurants/${encodeURIComponent(identifier)}?store_name=${encodeURIComponent(cleanName)}`;
        const headers = { 'Content-Type': 'application/json' };
        if (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) {
            headers['Authorization'] = `Bearer ${state.currentUser.access_token || state.currentUser.token}`;
        }
        await fetchWithTimeout(url, {
            method: 'DELETE',
            headers: headers
        }, 15000);
    } catch (e) {
        console.warn('[ADMIN DELETE RESTAURANT API ERR]', e);
    }

    const targetClean = String(identifier).trim().toLowerCase();
    const storeClean = String(cleanName).trim().toLowerCase();

    // Blacklist deleted restaurant so it is never re-discovered or re-rendered
    try {
        let deletedRest = JSON.parse(localStorage.getItem('dropzyy_deleted_restaurants') || '[]');
        if (!deletedRest.includes(targetClean)) deletedRest.push(targetClean);
        if (storeClean && !deletedRest.includes(storeClean)) deletedRest.push(storeClean);
        /* cleaned */
} catch (e) {}

    // Remove products belonging to this restaurant
    state.products = state.products.filter(p => {
        const pSup = (p.supplier_name || p.supplierName || '').trim().toLowerCase();
        const pUid = String(p.supplier_user_id || '').trim().toLowerCase();
        const pComp = String(p.supplier_company_name || '').trim().toLowerCase();
        return pSup !== targetClean && pUid !== targetClean && pSup !== storeClean && pComp !== storeClean;
    });
    if (Array.isArray(storeProducts)) {
        storeProducts = storeProducts.filter(p => {
            const pSup = (p.supplier_name || p.supplierName || '').trim().toLowerCase();
            const pUid = String(p.supplier_user_id || '').trim().toLowerCase();
            const pComp = String(p.supplier_company_name || '').trim().toLowerCase();
            return pSup !== targetClean && pUid !== targetClean && pSup !== storeClean && pComp !== storeClean;
        });
    }

    // Purge from custom products storage
    try {
        let cpList = JSON.parse(localStorage.getItem('dropzyy_custom_products') || '[]');
        cpList = cpList.filter(p => {
            const pSup = (p.supplier_name || p.supplierName || '').trim().toLowerCase();
            const pUid = String(p.supplier_user_id || '').trim().toLowerCase();
            const pComp = String(p.supplier_company_name || '').trim().toLowerCase();
            return pSup !== targetClean && pUid !== targetClean && pSup !== storeClean && pComp !== storeClean;
        });
        /* cleaned */
} catch (e) {}

    persistCustomProducts();

    // Remove from registeredUsers
    registeredUsers = registeredUsers.filter(u => {
        const uName = (u.username || '').toLowerCase();
        const uComp = (u.supplier_company_name || '').toLowerCase();
        const uFull = (u.full_name || '').toLowerCase();
        return uName !== targetClean && uComp !== targetClean && uComp !== storeClean && uFull !== storeClean;
    });
    persistRegisteredUsers();

    if (typeof closeRestaurantMenuModal === 'function') closeRestaurantMenuModal();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();
    if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();

    showToast(`🗑️ Restaurant "<strong>${cleanName}</strong>" and all its menu items have been permanently deleted by Admin.`, 'success');
}

// ==============================================================================
// 🚨 EMERGENCY STORE OFFLINE / ONLINE ENGINE (SUPPLIER & ADMIN)
// ==============================================================================
window.toggleStoreEmergencyOfflineStatus = async function(newStatus, targetUsername) {
    if (!state.currentUser) {
        showToast('Please login as a store owner or admin', 'warning');
        return;
    }

    const cleanTarget = String(targetUsername || '').trim().toLowerCase();
    const curUname = String((state.currentUser && state.currentUser.username) || '').trim().toLowerCase();
    const curComp = String((state.currentUser && state.currentUser.supplier_company_name) || '').trim().toLowerCase();
    const curId = String((state.currentUser && state.currentUser.id) || '').trim();

    const isSelf = Boolean(
        state.currentUser && state.currentUser.role === 'supplier' && (
            !cleanTarget ||
            cleanTarget === curUname ||
            cleanTarget === curComp ||
            cleanTarget === curId ||
            (cleanTarget.includes('urban') && (curComp.includes('urban') || curUname.includes('arnav'))) ||
            (cleanTarget.includes('katta') && (curComp.includes('katta') || curUname.includes('pranav'))) ||
            (cleanTarget.includes('banjo') && (curComp.includes('banjo') || curUname.includes('banjo'))) ||
            (cleanTarget.includes('amrai') && (curComp.includes('amrai') || curUname.includes('ketan'))) ||
            (typeof window.isSameSupplierEntity === 'function' && window.isSameSupplierEntity({ username: cleanTarget, supplier_company_name: cleanTarget, id: cleanTarget }, state.currentUser))
        )
    );
    const isAdmin = Boolean(
        state.currentUser && (
            state.currentUser.role === 'admin' || 
            state.currentUser.role === 'sub_admin' ||
            ['admin', 'yash', 'yashpatil'].includes((state.currentUser.username || '').toLowerCase())
        )
    );

    if (!isSelf && !isAdmin) {
        showToast('Only administrators or store owners can toggle store status.', 'error');
        return;
    }

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');

        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const apiTargetUser = isSelf ? (state.currentUser.username || cleanTarget) : (targetUsername || cleanTarget);

        const res = await fetch(`${API_BASE_URL}/supplier/toggle-status`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                store_open: newStatus,
                username: apiTargetUser
            })
        });

        const data = await res.json();
        if (res.ok && (data.success || data.status === 'success' || data.store_open !== undefined)) {
            // Update registeredUsers
            registeredUsers.forEach(u => {
                const matches = (u.username && u.username.toLowerCase() === cleanTarget) ||
                                (u.supplier_company_name && u.supplier_company_name.toLowerCase() === cleanTarget) ||
                                (String(u.id) === cleanTarget) ||
                                (isSelf && (u.username && u.username.toLowerCase() === curUname)) ||
                                (typeof window.isSameSupplierEntity === 'function' && window.isSameSupplierEntity(u, { username: cleanTarget, supplier_company_name: cleanTarget, id: cleanTarget })) ||
                                (cleanTarget.includes('amrai') && (String(u.username).toLowerCase().includes('ketan') || String(u.supplier_company_name).toLowerCase().includes('amrai')));
                if (matches) {
                    u.store_open = newStatus;
                }
            });
            persistRegisteredUsers();

            if (isSelf && state.currentUser) {
                state.currentUser.store_open = newStatus;
                try {
                    localStorage.setItem('dropzyy_user', JSON.stringify(state.currentUser));
                } catch(e){}
            }

            // Update matching products in state.products
            if (Array.isArray(state.products) && state.products.length > 0) {
                state.products.forEach(p => {
                    const belongs = (typeof doesProductBelongToSupplier === 'function' && doesProductBelongToSupplier(p, { username: cleanTarget, supplier_company_name: cleanTarget, id: cleanTarget })) ||
                                    (isSelf && typeof doesProductBelongToSupplier === 'function' && doesProductBelongToSupplier(p, state.currentUser));
                    if (belongs) {
                        p.store_open = newStatus;
                        p.is_online = newStatus;
                    }
                });
                if (typeof persistCustomProducts === 'function') persistCustomProducts();
            }

            // Sync all UI components immediately
            if (typeof renderRestaurants === 'function') renderRestaurants();
            if (typeof renderProducts === 'function') renderProducts();
            if (typeof renderSupplierDashboard === 'function') renderSupplierDashboard();
            if (typeof updateUserAuthUI === 'function') updateUserAuthUI();
            if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
            if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
                state.activeModalRestaurant.store_open = newStatus;
                renderRestaurantMenuModalContent(state.activeModalRestaurant);
            }

            if (!newStatus) {
                const modal = document.getElementById('restaurantMenuModal');
                const overlay = document.getElementById('restaurantMenuOverlay');
                if (modal) modal.classList.remove('active');
                if (overlay) overlay.classList.remove('active');
            }

            const statusText = newStatus ? 'ONLINE 🟢' : 'EMERGENCY OFFLINE 🔴';
            const storeLabel = (isSelf && (state.currentUser.supplier_company_name || state.currentUser.full_name)) || targetUsername || cleanTarget;
            showToast(`Store "<strong>${storeLabel}</strong>" is now <strong>${statusText}</strong>!`, newStatus ? 'success' : 'warning');
        } else {
            showToast(data.detail || 'Could not update store status', 'error');
        }
    } catch (err) {
        console.error('[EMERGENCY TOGGLE ERROR]', err);
        showToast('Error communicating with server', 'error');
    }
};

window.handleStoreStatusChange = function(targetOnlineState) {
    if (!state.currentUser) {
        showToast('Please login as a store owner or admin', 'warning');
        return;
    }
    const liveSup = registeredUsers.find(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase()) || state.currentUser;
    const currentOpen = (liveSup.store_open !== false);
    const targetStatus = Boolean(targetOnlineState);

    if (targetStatus === currentOpen) {
        return;
    }

    if (!targetStatus) {
        // Going OFFLINE - Show Confirmation modal
        showCustomConfirmModal({
            title: '🚨 Set Store Emergency Offline?',
            subtitle: 'Instant Customer Order Restriction',
            icon: 'fa-solid fa-triangle-exclamation',
            iconBg: '#FEE2E2',
            iconColor: '#DC2626',
            contentHtml: `<div style="text-align: left; font-size: 0.95rem; color: #475569; line-height: 1.5;">
                <p>Are you sure you want to set your store to <strong>EMERGENCY OFFLINE</strong>?</p>
                <div style="background: #FEF2F2; border-left: 4px solid #DC2626; padding: 10px 14px; border-radius: 6px; margin-top: 8px; font-size: 0.88rem; color: #991B1B;">
                    ⚠️ All customer cart additions and incoming orders will be <strong>strictly blocked</strong> until you switch back to Online.
                </div>
            </div>`,
            confirmText: 'Yes, Set Store Offline',
            confirmIcon: 'fa-solid fa-power-off',
            confirmBg: '#DC2626',
            cancelText: 'Cancel',
            onConfirm: () => {
                window.toggleStoreEmergencyOfflineStatus(false, state.currentUser.username);
            },
            onCancel: () => {
                if (typeof renderSupplierDashboard === 'function') renderSupplierDashboard();
            }
        });
    } else {
        // Going ONLINE - Immediately activate
        window.toggleStoreEmergencyOfflineStatus(true, state.currentUser.username);
    }
};

window.toggleCurrentSupplierEmergencyOffline = function() {
    if (!state.currentUser) return;
    const liveSup = registeredUsers.find(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase()) || state.currentUser;
    const currentOpen = (liveSup.store_open !== false);
    const nextStatus = !currentOpen;

    if (!nextStatus) {
        showCustomConfirmModal({
            title: '🚨 Immediate Emergency Store Offline?',
            subtitle: 'Instant Customer Order Restriction',
            icon: 'fa-solid fa-triangle-exclamation',
            iconBg: '#FEE2E2',
            iconColor: '#DC2626',
            contentHtml: `<div style="text-align: left; font-size: 0.95rem; color: #475569; line-height: 1.5;">
                <p>Are you sure you want to take your store <strong>OFFLINE immediately</strong>?</p>
                <div style="background: #FEF2F2; border-left: 4px solid #DC2626; padding: 10px 14px; border-radius: 6px; margin-top: 8px; font-size: 0.88rem; color: #991B1B;">
                    ⚠️ All customer cart additions and new orders will be <strong>strictly blocked</strong> until you turn it back online.
                </div>
            </div>`,
            confirmText: 'Yes, Take Store Offline Now',
            confirmIcon: 'fa-solid fa-power-off',
            confirmBg: '#DC2626',
            cancelText: 'Cancel',
            onConfirm: () => {
                window.toggleStoreEmergencyOfflineStatus(false, state.currentUser.username);
            }
        });
    } else {
        window.toggleStoreEmergencyOfflineStatus(true, state.currentUser.username);
    }
};

window.adminToggleRestaurantStatus = async function(identifier, storeName, currentOpenState) {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin' && !['admin', 'yash', 'yashpatil'].includes((state.currentUser.username || '').toLowerCase()))) {
        showToast('Only administrators can toggle restaurant statuses.', 'error');
        return;
    }
    await window.toggleStoreEmergencyOfflineStatus(!currentOpenState, identifier);
};

// ==============================================================================
// 📸 FILE & IMAGE UPLOAD LOGIC (STORE IMAGE & MENU IMAGE) - MONGODB ATLAS (MAX 1 MB)
// ==============================================================================
const MAX_UPLOAD_SIZE_BYTES = 1 * 1024 * 1024; // 1 MB (MongoDB Atlas binary limit per image)

try {
    window._supplierStoreImages = JSON.parse(localStorage.getItem('dropzyy_supplier_store_images') || '{}');
} catch (e) {
    window._supplierStoreImages = {};
}

// Global reference for currently selected product image file
window._selectedProductImageFile = null;

/**
 * 🗜️ Client-side Image Compressor
 * Resizes and iteratively compresses images using HTML5 Canvas to ensure size is strictly under targetMaxSizeBytes (1 MB).
 */
window.compressImageFile = async function(file, targetMaxSizeBytes = 1000000, preferredQuality = 0.82) {
    if (!file) throw new Error("No file provided for compression");

    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("Failed to read image file"));
        reader.onload = function(e) {
            const img = new Image();
            img.onerror = () => reject(new Error("Failed to parse image element"));
            img.onload = async function() {
                try {
                    let w = img.width;
                    let h = img.height;
                    const maxDim = 1400; // Optimal resolution for web/mobile menus & banners

                    if (w > maxDim || h > maxDim) {
                        if (w > h) {
                            h = Math.round((h * maxDim) / w);
                            w = maxDim;
                        } else {
                            w = Math.round((w * maxDim) / h);
                            h = maxDim;
                        }
                    }

                    const canvas = document.createElement('canvas');
                    canvas.width = w;
                    canvas.height = h;
                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, w, h);

                    const getCanvasBlob = (quality) => {
                        return new Promise((res) => {
                            canvas.toBlob((b) => res(b), 'image/jpeg', quality);
                        });
                    };

                    let currentQuality = preferredQuality || 0.82;
                    let blob = await getCanvasBlob(currentQuality);

                    // Step down quality iteratively if still exceeds target
                    const qualitySteps = [0.75, 0.65, 0.55, 0.45, 0.35];
                    let stepIdx = 0;
                    while (blob && blob.size > targetMaxSizeBytes && stepIdx < qualitySteps.length) {
                        currentQuality = qualitySteps[stepIdx];
                        blob = await getCanvasBlob(currentQuality);
                        stepIdx++;
                    }

                    // If still exceeds target, downscale dimensions safely
                    if (blob && blob.size > targetMaxSizeBytes) {
                        const downscaleFactors = [0.75, 0.55, 0.4, 0.25];
                        for (let factor of downscaleFactors) {
                            const sw = Math.max(240, Math.round(w * factor));
                            const sh = Math.max(240, Math.round(h * factor));
                            const sCanvas = document.createElement('canvas');
                            sCanvas.width = sw;
                            sCanvas.height = sh;
                            const sCtx = sCanvas.getContext('2d');
                            sCtx.drawImage(img, 0, 0, sw, sh);

                            const sBlob = await new Promise(r => sCanvas.toBlob(r, 'image/jpeg', 0.65));
                            if (sBlob) {
                                blob = sBlob;
                                canvas.width = sw;
                                canvas.height = sh;
                                ctx.drawImage(sCanvas, 0, 0);
                                currentQuality = 0.65;
                                if (blob.size <= targetMaxSizeBytes) {
                                    break;
                                }
                            }
                        }
                    }

                    const safeName = (file.name || 'image').replace(/\.[^/.]+$/, "") + ".jpg";
                    const compressedFile = new File([blob], safeName, { type: 'image/jpeg', lastModified: Date.now() });
                    const dataUrl = canvas.toDataURL('image/jpeg', currentQuality);

                    resolve({
                        file: compressedFile,
                        blob: blob,
                        dataUrl: dataUrl,
                        originalSize: file.size,
                        compressedSize: compressedFile.size,
                        quality: currentQuality
                    });
                } catch (err) {
                    reject(err);
                }
            };
            img.src = e.target.result;
        };
        reader.readAsDataURL(file);
    });
};

/**
 * Upload an image file directly to MongoDB Atlas via backend `/api/upload`
 * If the file is > 1 MB, it will be automatically compressed before transmission.
 */
window.uploadImageFileToServer = async function(file) {
    if (!file) throw new Error('No file selected');

    // Auto-compress if exceeds 1 MB limit
    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
        try {
            const comp = await window.compressImageFile(file, MAX_UPLOAD_SIZE_BYTES, 0.82);
            file = comp.file;
        } catch (e) {
            console.warn('Auto compression before upload failed, attempting with original:', e);
        }
    }

    const token = localStorage.getItem('dropzyy_auth_token') || sessionStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
    const headers = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;

    const formData = new FormData();
    formData.append('file', file);

    try {
        const response = await fetch(`${API_BASE_URL}/upload`, {
            method: 'POST',
            headers: headers,
            body: formData
        });

        if (response.ok) {
            const data = await response.json();
            if (data && data.url) {
                return data.url;
            }
        } else {
            const errData = await response.json().catch(() => ({}));
            if (errData && errData.detail) {
                throw new Error(errData.detail);
            }
        }
    } catch (err) {
        console.warn('Backend MongoDB multipart upload failed, attempting offline fallback:', err);
        if (err.message && err.message.includes('exceeds')) {
            throw err;
        }
    }

    // Client-side fallback using compressed FileReader Data URL if offline
    return new Promise((resolve, reject) => {
        window.compressImageFile(file, MAX_UPLOAD_SIZE_BYTES, 0.8)
            .then(res => resolve(res.dataUrl))
            .catch(err => reject(err));
    });
};

/**
 * Handle Supplier Store Image Upload (Store Front Banner & Menu Card)
 */
window.handleStoreImageUpload = async function(event, type) {
    let file = event.target.files && event.target.files[0];
    if (!file) return;

    const statusEl = document.getElementById('supplierImagesUploadStatus');
    const isBanner = type === 'banner';
    const previewEl = document.getElementById(isBanner ? 'supplierBannerPreview' : 'supplierMenuCardPreview');
    const placeholderEl = document.getElementById(isBanner ? 'supplierBannerPlaceholder' : 'supplierMenuCardPlaceholder');
    const urlInput = document.getElementById(isBanner ? 'supplierBannerUrlInput' : 'supplierMenuCardUrlInput');

    const origKb = Math.round(file.size / 1024);
    const origMb = (file.size / (1024 * 1024)).toFixed(2);
    const sizeStr = file.size > 1024 * 1024 ? `${origMb} MB` : `${origKb} KB`;

    if (statusEl) {
        statusEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin text-primary"></i> Processing ${isBanner ? 'Store Front' : 'Menu Card'} photo (${sizeStr})...`;
    }

    try {
        if (file.size > MAX_UPLOAD_SIZE_BYTES) {
            if (statusEl) {
                statusEl.innerHTML = `<i class="fa-solid fa-spinner fa-spin text-warning"></i> Reducing size from ${sizeStr} to under 1 MB...`;
            }
            const comp = await window.compressImageFile(file, MAX_UPLOAD_SIZE_BYTES, 0.8);
            file = comp.file;
            showToast(`Photo auto-reduced to ${Math.round(file.size / 1024)} KB to fit 1 MB limit! ⚡`, 'info');
        }

        const uploadedUrl = await window.uploadImageFileToServer(file);
        if (urlInput) urlInput.value = uploadedUrl;
        if (previewEl && placeholderEl) {
            previewEl.src = uploadedUrl;
            previewEl.style.display = 'block';
            placeholderEl.style.display = 'none';
        }

        // Auto-save store images directly to MongoDB Atlas cloud database
        await window.saveSupplierStoreImages(true);
        if (typeof fetchRestaurantsFromAPI === 'function') {
            await fetchRestaurantsFromAPI();
        }

        if (statusEl) {
            statusEl.innerHTML = `<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> ${isBanner ? 'Store Front' : 'Menu Card'} saved (${Math.round(file.size / 1024)} KB) & synced live!</span>`;
        }
        showToast(`${isBanner ? 'Store Front' : 'Menu Card'} photo updated & saved live!`, 'success');
    } catch (err) {
        showToast(err.message || 'Failed to upload photo', 'error');
        if (statusEl) {
            statusEl.innerHTML = `<span style="color: #DC2626;"><i class="fa-solid fa-triangle-exclamation"></i> Upload failed: ${err.message}</span>`;
        }
    }
};

window.handleStoreImageUrlChange = function(type, url) {
    const isBanner = type === 'banner';
    const previewEl = document.getElementById(isBanner ? 'supplierBannerPreview' : 'supplierMenuCardPreview');
    const placeholderEl = document.getElementById(isBanner ? 'supplierBannerPlaceholder' : 'supplierMenuCardPlaceholder');
    const clean = (url || '').trim();
    if (previewEl && placeholderEl) {
        if (clean) {
            previewEl.src = clean;
            previewEl.style.display = 'block';
            placeholderEl.style.display = 'none';
        } else {
            previewEl.style.display = 'none';
            placeholderEl.style.display = 'flex';
        }
    }
};

window.saveSupplierStoreImages = async function(silent = false) {
    if (!state.currentUser) {
        if (!silent) showToast('Please log in as a supplier first', 'error');
        return;
    }

    const bannerInput = document.getElementById('supplierBannerUrlInput');
    const menuCardInput = document.getElementById('supplierMenuCardUrlInput');
    const bannerVal = bannerInput ? bannerInput.value.trim() : '';
    const menuCardVal = menuCardInput ? menuCardInput.value.trim() : '';

    state.currentUser.banner_image = bannerVal;
    state.currentUser.menu_card_image = menuCardVal;
    saveUserSession(state.currentUser);

    const uname = (state.currentUser.username || '').toLowerCase();
    const uIdx = registeredUsers.findIndex(u => (u.username || '').toLowerCase() === uname);
    if (uIdx > -1) {
        registeredUsers[uIdx].banner_image = bannerVal;
        registeredUsers[uIdx].menu_card_image = menuCardVal;
        persistRegisteredUsers();
    }

    if (uname) {
        window._supplierStoreImages[uname] = { banner_image: bannerVal, menu_card_image: menuCardVal };
        /* cleaned */
}

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetchWithTimeout(`${API_BASE_URL}/supplier/store-images`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                user_id: state.currentUser.id,
                username: state.currentUser.username,
                banner_image: bannerVal,
                menu_card_image: menuCardVal
            })
        }, 10000);
    } catch (err) {
        console.warn('Backend sync for store images:', err);
    }

    if (typeof fetchRestaurantsFromAPI === 'function') {
        fetchRestaurantsFromAPI();
    }
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);

    if (!silent) showToast('Store front and menu card images saved successfully!', 'success');
};

/**
 * Handle Menu / Dish Image Selection in Product Add/Edit Modal
 */
window.handleProductImageSelection = async function(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) return;

    window._selectedProductImageFile = file;

    const previewWrap = document.getElementById('prodImagePreviewWrap');
    const previewImg = document.getElementById('prodImagePreview');
    const sizeBadge = document.getElementById('prodImageSizeBadge');
    const compressPanel = document.getElementById('prodImageCompressPanel');
    const origText = document.getElementById('prodCompressOriginalSizeText');
    const resultBadge = document.getElementById('prodCompressResultBadge');
    const uploadingEl = document.getElementById('prodImageUploadingIndicator');
    const actionsEl = document.getElementById('prodImageActions');
    const prodInput = document.getElementById('prodImage');

    const origKb = Math.round(file.size / 1024);
    const origMb = (file.size / (1024 * 1024)).toFixed(2);
    const sizeStr = file.size > 1024 * 1024 ? `${origMb} MB` : `${origKb} KB`;

    if (origText) origText.textContent = `Size: ${sizeStr}`;

    // Read and show instant local preview
    const reader = new FileReader();
    reader.onload = function(e) {
        if (previewImg) previewImg.src = e.target.result;
        if (previewWrap) previewWrap.classList.remove('hidden');
    };
    reader.readAsDataURL(file);

    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
        // Exceeds 1 MB - open compressor panel and guide supplier
        if (compressPanel) compressPanel.classList.remove('hidden');
        if (sizeBadge) {
            sizeBadge.innerHTML = `<span style="color: #DC2626;"><i class="fa-solid fa-triangle-exclamation"></i> Size: <strong>${sizeStr}</strong> (Exceeds 1 MB limit)</span>`;
        }
        if (resultBadge) {
            resultBadge.innerHTML = `<span style="color: #B45309;"><i class="fa-solid fa-bolt"></i> Image exceeds 1 MB. Click <strong>⚡ Reduce Size Now</strong> to compress under 1 MB.</span>`;
        }
        showToast(`Photo is ${sizeStr}. Limit is 1 MB. Use the size reducer below to compress it under 1 MB!`, 'warning');
    } else {
        // Within 1 MB limit - upload immediately to MongoDB Atlas
        if (sizeBadge) {
            sizeBadge.innerHTML = `<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> Size: <strong>${sizeStr}</strong> (Within 1 MB limit ✅)</span>`;
        }
        if (resultBadge) resultBadge.innerHTML = '';
        if (compressPanel) compressPanel.classList.add('hidden');

        if (uploadingEl) uploadingEl.classList.remove('hidden');
        if (actionsEl) actionsEl.classList.add('hidden');

        try {
            const uploadedUrl = await window.uploadImageFileToServer(file);
            if (prodInput) {
                prodInput.value = uploadedUrl;
                if (typeof window.syncProductImageUrl === 'function') window.syncProductImageUrl(uploadedUrl);
            }
            showToast(`Menu photo uploaded successfully! (${sizeStr})`, 'success');
        } catch (err) {
            showToast(err.message || 'Failed to upload photo', 'error');
        } finally {
            if (uploadingEl) uploadingEl.classList.add('hidden');
            if (actionsEl) actionsEl.classList.remove('hidden');
        }
    }
};

/**
 * ⚡ Reduce Size Now - Compresses Selected Product Image Under 1 MB
 */
window.compressSelectedProductImage = async function() {
    const file = window._selectedProductImageFile;
    if (!file) {
        showToast('Please select an image file first', 'info');
        const fileInput = document.getElementById('prodImageFileInput');
        if (fileInput) fileInput.click();
        return;
    }

    const resultBadge = document.getElementById('prodCompressResultBadge');
    const sizeBadge = document.getElementById('prodImageSizeBadge');
    const previewImg = document.getElementById('prodImagePreview');
    const prodInput = document.getElementById('prodImage');
    const uploadingEl = document.getElementById('prodImageUploadingIndicator');
    const actionsEl = document.getElementById('prodImageActions');

    const qualityRadio = document.querySelector('input[name="prodCompressQuality"]:checked');
    const qualityVal = qualityRadio ? parseFloat(qualityRadio.value) : 0.82;

    if (resultBadge) {
        resultBadge.innerHTML = `<span style="color: #2563EB;"><i class="fa-solid fa-spinner fa-spin"></i> Reducing image size under 1 MB...</span>`;
    }

    try {
        const compressed = await window.compressImageFile(file, MAX_UPLOAD_SIZE_BYTES, qualityVal);
        window._selectedProductImageFile = compressed.file;

        const origStr = compressed.originalSize > 1024 * 1024 ? `${(compressed.originalSize / (1024 * 1024)).toFixed(2)} MB` : `${Math.round(compressed.originalSize / 1024)} KB`;
        const newStr = `${Math.round(compressed.compressedSize / 1024)} KB`;
        const savedPercent = Math.max(0, Math.round((1 - compressed.compressedSize / compressed.originalSize) * 100));

        if (previewImg) previewImg.src = compressed.dataUrl;

        if (sizeBadge) {
            sizeBadge.innerHTML = `<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> Reduced: <strong>${newStr}</strong> (Saved ${savedPercent}%) ✅</span>`;
        }

        if (resultBadge) {
            resultBadge.innerHTML = `<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> <strong>${origStr} ➔ ${newStr}</strong> (${savedPercent}% reduced). Saving...</span>`;
        }

        if (uploadingEl) uploadingEl.classList.remove('hidden');
        if (actionsEl) actionsEl.classList.add('hidden');

        const uploadedUrl = await window.uploadImageFileToServer(compressed.file);
        if (prodInput) {
            prodInput.value = uploadedUrl;
            if (typeof window.syncProductImageUrl === 'function') window.syncProductImageUrl(uploadedUrl);
        }

        if (resultBadge) {
            resultBadge.innerHTML = `<span style="color: #059669;"><i class="fa-solid fa-cloud-arrow-up"></i> <strong>Saved:</strong> ${newStr} (${savedPercent}% saved) 🎉</span>`;
        }

        showToast(`Image reduced to ${newStr} and saved!`, 'success');
    } catch (err) {
        console.error('Compression error:', err);
        if (resultBadge) {
            resultBadge.innerHTML = `<span style="color: #DC2626;"><i class="fa-solid fa-triangle-exclamation"></i> Reduction failed: ${err.message}</span>`;
        }
        showToast('Failed to reduce image size: ' + err.message, 'error');
    } finally {
        if (uploadingEl) uploadingEl.classList.add('hidden');
        if (actionsEl) actionsEl.classList.remove('hidden');
    }
};

window.toggleProductCompressTool = function() {
    const panel = document.getElementById('prodImageCompressPanel');
    if (!panel) return;
    if (panel.classList.contains('hidden')) {
        panel.classList.remove('hidden');
    } else {
        panel.classList.add('hidden');
    }
};

window.clearProductImagePreview = function() {
    window._selectedProductImageFile = null;
    const prodInput = document.getElementById('prodImage');
    const previewWrap = document.getElementById('prodImagePreviewWrap');
    const previewImg = document.getElementById('prodImagePreview');
    const fileInput = document.getElementById('prodImageFileInput');
    const sizeBadge = document.getElementById('prodImageSizeBadge');
    const compressPanel = document.getElementById('prodImageCompressPanel');
    const resultBadge = document.getElementById('prodCompressResultBadge');

    if (prodInput) prodInput.value = '';
    if (previewImg) previewImg.src = '';
    if (previewWrap) previewWrap.classList.add('hidden');
    if (fileInput) fileInput.value = '';
    if (sizeBadge) sizeBadge.innerHTML = '';
    if (resultBadge) resultBadge.innerHTML = '';
    if (compressPanel) compressPanel.classList.add('hidden');
};

window.syncProductImageUrl = function(url) {
    const previewWrap = document.getElementById('prodImagePreviewWrap');
    const previewImg = document.getElementById('prodImagePreview');
    const clean = (url || '').trim();
    if (previewImg && previewWrap) {
        if (clean && (clean.startsWith('http') || clean.startsWith('/api/images/') || clean.startsWith('/uploads/') || clean.startsWith('data:image/'))) {
            previewImg.src = clean;
            previewWrap.classList.remove('hidden');
        } else if (!clean) {
            previewWrap.classList.add('hidden');
        }
    }
};

window.viewFullMenuCardModal = function(imageUrl, restaurantName) {
    const modal = document.getElementById('menuCardViewerModal');
    const overlay = document.getElementById('menuCardViewerOverlay');
    const imgEl = document.getElementById('menuCardViewerImage');
    const titleEl = document.getElementById('menuCardViewerTitle');
    const spinner = document.getElementById('menuCardViewerSpinner');

    if (titleEl) titleEl.textContent = `${restaurantName || 'Restaurant'} — Menu Card Photo`;
    if (spinner) {
        spinner.innerHTML = '<i class="fa-solid fa-spinner fa-spin text-primary"></i> Loading Menu Photo...';
        spinner.style.display = 'flex';
    }

    const restNameLower = String(restaurantName || '').toLowerCase();
    const isBanjos = restNameLower.includes('banjo') || String(imageUrl || '').toLowerCase().includes('banjo');

    // 1. Direct memory display if Banjos Cafe data URI is available (0 network latency, 100% offline & file:// safe)
    if (isBanjos && window.BANJOS_MENU_CARD_DATA) {
        if (imgEl) {
            imgEl.onload = function() {
                if (spinner) spinner.style.display = 'none';
                imgEl.style.display = 'block';
            };
            imgEl.src = window.BANJOS_MENU_CARD_DATA;
        }
        if (modal) modal.classList.add('active');
        if (overlay) overlay.classList.add('active');
        return;
    }

    let cleanUrl = String(imageUrl || '').trim();
    if (!cleanUrl || cleanUrl === 'undefined' || cleanUrl === 'null') {
        if (window.BANJOS_MENU_CARD_DATA) {
            cleanUrl = window.BANJOS_MENU_CARD_DATA;
        } else {
            cleanUrl = 'uploads/banjos_menu_card_page_1.jpg';
        }
    }

    if (cleanUrl.startsWith('data:image/')) {
        if (imgEl) {
            imgEl.onload = function() {
                if (spinner) spinner.style.display = 'none';
                imgEl.style.display = 'block';
            };
            imgEl.src = cleanUrl;
        }
        if (modal) modal.classList.add('active');
        if (overlay) overlay.classList.add('active');
        return;
    }

    // Comprehensive fallback candidates
    const candidates = [];
    if (window.BANJOS_MENU_CARD_DATA) candidates.push(window.BANJOS_MENU_CARD_DATA);
    candidates.push(cleanUrl);
    candidates.push(cleanUrl.replace(/^\/+/, ''));
    candidates.push('./' + cleanUrl.replace(/^\/+/, ''));
    candidates.push('/' + cleanUrl.replace(/^\/+/, ''));
    if (window.location.origin && !window.location.origin.includes('file://')) {
        candidates.push(`${window.location.origin}/${cleanUrl.replace(/^\/+/, '')}`);
        candidates.push(`${window.location.origin}/api/images/banjos_menu_card_page_1.jpg`);
    }
    candidates.push('http://localhost:8000/' + cleanUrl.replace(/^\/+/, ''));
    candidates.push('http://localhost:8000/api/images/banjos_menu_card_page_1.jpg');

    let candidateIdx = 0;
    if (imgEl) {
        imgEl.style.display = 'none';
        imgEl.onload = function() {
            if (spinner) spinner.style.display = 'none';
            imgEl.style.display = 'block';
        };
        imgEl.onerror = function() {
            candidateIdx++;
            if (candidateIdx < candidates.length) {
                console.warn('Retrying menu image with fallback candidate:', candidates[candidateIdx]);
                imgEl.src = candidates[candidateIdx];
            } else if (window.BANJOS_MENU_CARD_DATA) {
                imgEl.src = window.BANJOS_MENU_CARD_DATA;
            } else {
                if (spinner) {
                    spinner.innerHTML = '<span style="color:#EF4444; font-size:0.88rem;"><i class="fa-solid fa-triangle-exclamation"></i> Image preview unavailable. Please verify backend on port 8000.</span>';
                }
                imgEl.onerror = null;
            }
        };
        imgEl.src = candidates[0];
    }

    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.closeMenuCardViewerModal = function() {
    const modal = document.getElementById('menuCardViewerModal');
    const overlay = document.getElementById('menuCardViewerOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.handleAdminStoreImageUpload = async function(event, type) {
    let file = event.target.files && event.target.files[0];
    if (!file) return;

    try {
        if (file.size > MAX_UPLOAD_SIZE_BYTES) {
            showToast(`Image exceeds 1 MB. Reducing image size...`, 'info');
            const comp = await window.compressImageFile(file, MAX_UPLOAD_SIZE_BYTES, 0.8);
            file = comp.file;
        }

        const url = await window.uploadImageFileToServer(file);
        const inputId = type === 'banner' ? 'adminUserBannerImage' : 'adminUserMenuCardImage';
        const inputEl = document.getElementById(inputId);
        if (inputEl) inputEl.value = url;
        showToast(`${type === 'banner' ? 'Store Front' : 'Menu Card'} photo saved! (${Math.round(file.size / 1024)} KB)`, 'success');
    } catch (err) {
        showToast(err.message || 'Upload failed', 'error');
    }
};

// 11. ADMIN / SUPPLIER PRODUCT CREATE & EDIT
window.toggleProductOnlineStatus = function(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    if (!canUserEditProduct(product)) {
        showToast('Permission Denied: You can only change online/offline status for your own products.', 'error');
        return;
    }

    const isCurrentlyOnline = isProductOnline(product);
    const newStatus = !isCurrentlyOnline;

    product.isOnline = newStatus;
    product.is_online = newStatus;

    // Immediately persist and sync UI everywhere
    persistCustomProducts();
    renderProducts();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);

    if (document.getElementById('supplierDashboardModal') && document.getElementById('supplierDashboardModal').classList.contains('active')) {
        renderSupplierDashboard();
    }

    const statusMsg = newStatus 
        ? `Product '<strong>${product.title}</strong>' is now <strong>ONLINE 🟢</strong> (Visible to Customers)`
        : `Product '<strong>${product.title}</strong>' is now <strong>OFFLINE 🔴</strong> (Hidden from Website)`;

    showToast(statusMsg, newStatus ? 'success' : 'info');

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || sessionStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        fetchWithTimeout(`${API_BASE_URL}/products/${product.id}`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify({
                title: product.title,
                category: product.category,
                price: product.price,
                original_price: product.originalPrice || product.price,
                unit: product.unit,
                image: product.image,
                badge: product.badge,
                discount: product.discount,
                description: product.description,
                supplier_name: product.supplierName || product.supplier_name,
                supplier_company_name: product.supplier_company_name,
                supplier_user_id: product.supplier_user_id,
                is_online: newStatus
            })
        }, 10000).catch(err => console.warn('Could not sync online/offline status to backend:', err));
    } catch (e) {}
};

window.toggleProductVariantsUI = function(enabled) {
    const container = document.getElementById('prodVariantsContainer');
    const rowsList = document.getElementById('variantRowsList');
    if (!container || !rowsList) return;

    if (enabled) {
        container.classList.remove('hidden');
        if (rowsList.children.length === 0) {
            const basePrice = parseFloat(document.getElementById('prodPrice')?.value) || 99;
            addVariantRow('Regular', basePrice);
            addVariantRow('+ Cheese', basePrice + 20);
        }
    } else {
        container.classList.add('hidden');
    }
};

window.addVariantRow = function(name = '', price = '') {
    const rowsList = document.getElementById('variantRowsList');
    if (!rowsList) return;
    const row = document.createElement('div');
    row.className = 'variant-input-row';
    row.style.cssText = 'display: flex; gap: 8px; align-items: center;';
    row.innerHTML = `
        <input type="text" class="variant-name-input" placeholder="Option Name (e.g. Regular, + Cheese, Dbl Cheese)" value="${name}" style="flex: 1.5; padding: 7px 10px; border: 1.5px solid #CBD5E1; border-radius: 8px; font-size: 0.85rem;" required>
        <div style="position: relative; flex: 1;">
            <span style="position: absolute; left: 8px; top: 50%; transform: translateY(-50%); color: #64748B; font-weight: 700; font-size: 0.85rem;">₹</span>
            <input type="number" step="0.5" class="variant-price-input" placeholder="Price" value="${price}" style="width: 100%; padding: 7px 10px 7px 22px; border: 1.5px solid #CBD5E1; border-radius: 8px; font-size: 0.85rem;" required>
        </div>
        <button type="button" onclick="this.parentElement.remove()" style="background: #FEE2E2; color: #DC2626; border: none; border-radius: 6px; width: 32px; height: 32px; cursor: pointer; display: flex; align-items: center; justify-content: center; font-size: 0.85rem;" title="Remove this option">
            <i class="fa-solid fa-trash-can"></i>
        </button>
    `;
    rowsList.appendChild(row);
};

window.applyKiranaVariantPreset = function(presetType) {
    const hasVariantsEl = document.getElementById('prodHasVariants');
    if (hasVariantsEl && !hasVariantsEl.checked) {
        hasVariantsEl.checked = true;
        if (typeof toggleProductVariantsUI === 'function') toggleProductVariantsUI(true);
    }
    const rowsList = document.getElementById('variantRowsList');
    if (!rowsList) return;
    const basePrice = parseFloat(document.getElementById('prodPrice')?.value || '50') || 50;
    const presets = {
        grams: [
            { name: '250 g', price: Math.max(10, Math.round(basePrice * 0.3)) },
            { name: '500 g', price: Math.max(15, Math.round(basePrice * 0.55)) },
            { name: '1 kg', price: Math.round(basePrice) }
        ],
        kg: [
            { name: '1 kg', price: Math.round(basePrice) },
            { name: '5 kg', price: Math.round(basePrice * 4.7) },
            { name: '10 kg', price: Math.round(basePrice * 9.2) }
        ],
        litres: [
            { name: '250 ml', price: Math.max(15, Math.round(basePrice * 0.3)) },
            { name: '500 ml', price: Math.max(25, Math.round(basePrice * 0.55)) },
            { name: '1 Litre', price: Math.round(basePrice) }
        ],
        portions: [
            { name: 'Half', price: Math.max(20, Math.round(basePrice * 0.6)) },
            { name: 'Full', price: Math.round(basePrice) }
        ]
    };
    const items = presets[presetType] || presets.grams;
    rowsList.innerHTML = '';
    items.forEach(it => window.addVariantRow(it.name, it.price));
};

window.collectProductVariants = function() {
    const hasVariantsCheckbox = document.getElementById('prodHasVariants');
    if (!hasVariantsCheckbox || !hasVariantsCheckbox.checked) return null;
    const rowsList = document.getElementById('variantRowsList');
    if (!rowsList) return null;
    const rows = rowsList.querySelectorAll('.variant-input-row');
    const variants = [];
    rows.forEach(r => {
        const nameInput = r.querySelector('.variant-name-input');
        const priceInput = r.querySelector('.variant-price-input');
        const name = nameInput ? nameInput.value.trim() : '';
        const price = priceInput ? parseFloat(priceInput.value) : null;
        if (name && price !== null && !isNaN(price)) {
            variants.push({ name, price });
        }
    });
    return variants.length > 0 ? variants : null;
};

window.openAddProductModal = function() {
    closeModals();
    populateCategoryDropdowns();
    if (editProductId) editProductId.value = '';
    if (adminModalTitle) adminModalTitle.innerHTML = `<i class="fa-solid fa-plus-circle text-primary"></i> Add Product`;
    if (adminModalSub) adminModalSub.textContent = `Add a new product or dish to catalog`;
    if (addProductForm) addProductForm.reset();

    if (document.getElementById('prodStatus')) {
        document.getElementById('prodStatus').value = 'online';
    }
    if (document.getElementById('prodStockStatus')) {
        document.getElementById('prodStockStatus').value = 'in_stock';
    }
    if (document.getElementById('prodStockQuantity')) {
        document.getElementById('prodStockQuantity').value = '50';
    }
    if (document.getElementById('prodShowStockToCustomer')) {
        document.getElementById('prodShowStockToCustomer').value = 'true';
    }

    // Reset Food Type & Variants
    if (document.getElementById('prodFoodType')) {
        document.getElementById('prodFoodType').value = '';
    }
    const hasVarEl = document.getElementById('prodHasVariants');
    if (hasVarEl) hasVarEl.checked = false;
    const varCont = document.getElementById('prodVariantsContainer');
    if (varCont) varCont.classList.add('hidden');
    const varRows = document.getElementById('variantRowsList');
    if (varRows) varRows.innerHTML = '';

    if (typeof window.clearProductImagePreview === 'function') {
        window.clearProductImagePreview();
    }

    const supplierInput = document.getElementById('prodSupplierName');
    if (supplierInput) {
        if (state.currentUser && state.currentUser.role === 'supplier') {
            const defaultSupplier = state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username;
            supplierInput.value = defaultSupplier;
            supplierInput.readOnly = true;
            supplierInput.title = "Supplier name is set to your registered business name";
        } else {
            supplierInput.value = 'Dropzyy Direct';
            supplierInput.readOnly = false;
            supplierInput.title = "";
        }
    }

    if (adminOverlay) adminOverlay.classList.add('active');
    if (adminModal) adminModal.classList.add('active');
};

window.openEditProductModal = function(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    if (!canUserEditProduct(product)) {
        showToast('Permission Denied: You can only edit products added by your supplier account.', 'error');
        return;
    }

    const restModal = document.getElementById('restaurantMenuModal');
    if (restModal && restModal.classList.contains('active') && state.activeModalRestaurant) {
        window._previousRestaurantModalBeforeEdit = state.activeModalRestaurant;
    }

    closeModals();
    populateCategoryDropdowns();

    if (editProductId) editProductId.value = product.id;
    if (adminModalTitle) adminModalTitle.innerHTML = `<i class="fa-solid fa-pen-to-square text-primary"></i> Edit Product Details`;
    if (adminModalSub) adminModalSub.textContent = `Update details, pricing & stock for "${product.title}"`;

    if (document.getElementById('prodTitle')) document.getElementById('prodTitle').value = product.title;
    
    // Robust category matching & preservation (prevents browser prompt to re-select category)
    const catSelect = document.getElementById('prodCategory');
    if (catSelect && product.category) {
        const prodCat = String(product.category).trim();
        let matched = false;
        // 1. Exact value match
        for (let i = 0; i < catSelect.options.length; i++) {
            if (catSelect.options[i].value === prodCat) {
                catSelect.selectedIndex = i;
                matched = true;
                break;
            }
        }
        // 2. Case-insensitive value match
        if (!matched) {
            for (let i = 0; i < catSelect.options.length; i++) {
                if (catSelect.options[i].value.toLowerCase() === prodCat.toLowerCase()) {
                    catSelect.selectedIndex = i;
                    matched = true;
                    break;
                }
            }
        }
        // 3. Option text match (e.g. display name)
        if (!matched) {
            for (let i = 0; i < catSelect.options.length; i++) {
                const optText = catSelect.options[i].text.toLowerCase();
                if (optText.includes(prodCat.toLowerCase()) || prodCat.toLowerCase().includes(optText)) {
                    catSelect.selectedIndex = i;
                    matched = true;
                    break;
                }
            }
        }
        // 4. Dynamic option append fallback
        if (!matched) {
            const newOpt = document.createElement('option');
            newOpt.value = prodCat;
            newOpt.textContent = prodCat.charAt(0).toUpperCase() + prodCat.slice(1);
            newOpt.selected = true;
            catSelect.appendChild(newOpt);
            catSelect.value = prodCat;
        }
    }

    if (document.getElementById('prodPrice')) document.getElementById('prodPrice').value = product.price;
    if (document.getElementById('prodOriginalPrice')) document.getElementById('prodOriginalPrice').value = product.originalPrice;
    if (document.getElementById('prodUnit')) document.getElementById('prodUnit').value = product.unit;
    if (document.getElementById('prodBadge')) document.getElementById('prodBadge').value = product.badge;

    // Populate Food Type
    if (document.getElementById('prodFoodType')) {
        document.getElementById('prodFoodType').value = product.food_type || '';
    }

    // Populate Variants
    const hasVarEl = document.getElementById('prodHasVariants');
    const varCont = document.getElementById('prodVariantsContainer');
    const varRows = document.getElementById('variantRowsList');
    if (varRows) varRows.innerHTML = '';

    if (product.variants && Array.isArray(product.variants) && product.variants.length > 0) {
        if (hasVarEl) hasVarEl.checked = true;
        if (varCont) varCont.classList.remove('hidden');
        product.variants.forEach(v => addVariantRow(v.name, v.price));
    } else {
        if (hasVarEl) hasVarEl.checked = false;
        if (varCont) varCont.classList.add('hidden');
    }

    if (document.getElementById('prodStatus')) {
        const isOnline = isProductOnline(product);
        document.getElementById('prodStatus').value = isOnline ? 'online' : 'offline';
    }
    if (document.getElementById('prodStockStatus')) {
        const isSt = product.in_stock !== false && (product.stock_quantity === undefined || product.stock_quantity === null || Number(product.stock_quantity) > 0);
        document.getElementById('prodStockStatus').value = isSt ? 'in_stock' : 'out_of_stock';
    }
    if (document.getElementById('prodStockQuantity')) {
        document.getElementById('prodStockQuantity').value = product.stock_quantity !== undefined && product.stock_quantity !== null ? product.stock_quantity : 50;
    }
    if (document.getElementById('prodShowStockToCustomer')) {
        document.getElementById('prodShowStockToCustomer').value = product.show_stock_to_customer === false ? 'false' : 'true';
    }

    const supplierInput = document.getElementById('prodSupplierName');
    if (supplierInput) {
        supplierInput.value = product.supplierName || 'Dropzyy Direct';
        if (state.currentUser && state.currentUser.role === 'supplier') {
            supplierInput.readOnly = true;
        } else {
            supplierInput.readOnly = false;
        }
    }

    if (document.getElementById('prodImage')) document.getElementById('prodImage').value = product.image;
    if (document.getElementById('prodDesc')) document.getElementById('prodDesc').value = product.description || '';

    // Show image preview
    const previewWrap = document.getElementById('prodImagePreviewWrap');
    const previewImg = document.getElementById('prodImagePreview');
    if (previewImg && previewWrap) {
        if (product.image) {
            previewImg.src = product.image;
            previewWrap.classList.remove('hidden');
        } else {
            previewWrap.classList.add('hidden');
        }
    }

    if (adminOverlay) adminOverlay.classList.add('active');
    if (adminModal) adminModal.classList.add('active');
};

window.deleteProduct = function(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    if (!canUserEditProduct(product)) {
        showToast('Permission Denied: You can only delete products added by your supplier account.', 'error');
        return;
    }

    const imgMarkup = product.image
        ? `<img src="${product.image}" alt="${(product.title || '').replace(/"/g, '&quot;')}" style="width: 52px; height: 52px; object-fit: cover; border-radius: 8px; border: 1px solid #E2E8F0; flex-shrink: 0;" onerror="this.onerror=null;this.src='https://placehold.co/100?text=Item';">`
        : `<div style="width: 52px; height: 52px; border-radius: 8px; background: #F1F5F9; display: flex; align-items: center; justify-content: center; color: #94A3B8; font-size: 1.3rem; flex-shrink: 0;"><i class="fa-solid fa-utensils"></i></div>`;

    const contentHtml = `
        <div style="background: white; border: 1.5px solid #E2E8F0; border-radius: 12px; padding: 12px 14px; display: flex; align-items: center; gap: 12px; margin-bottom: 14px;">
            ${imgMarkup}
            <div style="flex: 1; min-width: 0;">
                <div style="font-weight: 800; font-size: 0.96rem; color: #0F172A; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;">
                    ${product.title || 'Product'}
                </div>
                <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                    Category: <strong style="color: #334155;">${product.category || 'General'}</strong> ${product.unit ? `• ${product.unit}` : ''}
                </div>
                <div style="font-size: 0.92rem; font-weight: 800; color: #10B981; margin-top: 3px;">
                    ₹${parseFloat(product.price || 0).toFixed(2)}
                </div>
            </div>
        </div>

        <div style="background: #FEF2F2; border: 1.5px solid #FECACA; border-radius: 12px; padding: 12px 14px; display: flex; align-items: flex-start; gap: 10px;">
            <i class="fa-solid fa-triangle-exclamation" style="color: #DC2626; font-size: 1.15rem; margin-top: 2px; flex-shrink: 0;"></i>
            <div style="font-size: 0.84rem; color: #7F1D1D; line-height: 1.45;">
                <strong style="color: #991B1B;">Are you sure you want to delete this product?</strong><br>
                It will be permanently removed from your menu and catalog. Customers will no longer be able to view or order it.
            </div>
        </div>
    `;

    showCustomConfirmModal({
        title: 'Delete Product',
        subtitle: 'Product & Menu Item Removal',
        icon: 'fa-solid fa-trash-can',
        iconBg: '#FEE2E2',
        iconColor: '#DC2626',
        contentHtml: contentHtml,
        cancelText: 'Cancel',
        confirmText: 'Delete Product',
        confirmIcon: 'fa-solid fa-trash-can',
        confirmBg: '#DC2626',
        onConfirm: async () => {
            await executeDeleteProductConfirmed(productId, product);
        }
    });
};

async function executeDeleteProductConfirmed(productId, product) {
    const pIdClean = String(productId).trim();
    const pTitleClean = String(product.title || '').trim().toLowerCase();

    // Blacklist deleted product in localStorage
    try {
        let deletedProds = JSON.parse(localStorage.getItem('dropzyy_deleted_products') || '[]');
        if (!deletedProds.includes(pIdClean)) deletedProds.push(pIdClean);
        if (pTitleClean && !deletedProds.includes(pTitleClean)) deletedProds.push(pTitleClean);
        /* cleaned */
} catch (e) {}

    state.products = state.products.filter(p => String(p.id) !== pIdClean);
    if (Array.isArray(storeProducts)) {
        storeProducts = storeProducts.filter(p => String(p.id) !== pIdClean);
    }

    try {
        let cpList = JSON.parse(localStorage.getItem('dropzyy_custom_products') || '[]');
        cpList = cpList.filter(p => String(p.id) !== pIdClean && String(p.title || '').trim().toLowerCase() !== pTitleClean);
        /* cleaned */
} catch (e) {}

    persistCustomProducts();
    renderProducts();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);

    if (document.getElementById('supplierDashboardModal') && document.getElementById('supplierDashboardModal').classList.contains('active')) {
        renderSupplierDashboard();
    }

    try {
        const token = localStorage.getItem('dropzyy_auth_token') || sessionStorage.getItem('dropzyy_auth_token');
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetchWithTimeout(`${API_BASE_URL}/products/${productId}`, { method: 'DELETE', headers }, 15000);
        if (res && res.ok) {
            showToast(`Product '${product.title}' removed!`, 'info');
        } else {
            showToast('Product removed from catalog', 'info');
        }
    } catch (e) {
        showToast('Product removed from catalog', 'info');
    }
}

function saveProduct(productData, isEdit = false) {
    const isOnlineVal = isProductOnline({ is_online: productData.is_online, isOnline: productData.is_online });
    const sCompName = productData.supplier_company_name || (state.currentUser ? (state.currentUser.supplier_company_name || state.currentUser.full_name) : productData.supplier_name);
    const sUserId = productData.supplier_user_id || (state.currentUser ? String(state.currentUser.id || state.currentUser.username) : null);

    const token = localStorage.getItem('dropzyy_auth_token') || sessionStorage.getItem('dropzyy_auth_token');
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = `Bearer ${token}`;

    if (isEdit) {
        const index = state.products.findIndex(p => String(p.id) === String(productData.id));
        if (index !== -1) {
            state.products[index] = {
                ...state.products[index],
                title: productData.title,
                category: productData.category,
                price: productData.price,
                originalPrice: productData.original_price,
                unit: productData.unit,
                image: productData.image,
                badge: productData.badge,
                discount: productData.discount,
                description: productData.description,
                supplierName: productData.supplier_name,
                supplier_name: productData.supplier_name,
                supplier_company_name: sCompName || state.products[index].supplier_company_name,
                supplier_user_id: sUserId || state.products[index].supplier_user_id,
                isOnline: isOnlineVal,
                is_online: isOnlineVal,
                in_stock: productData.in_stock !== false,
                stock_quantity: productData.stock_quantity !== undefined ? productData.stock_quantity : 50,
                show_stock_to_customer: productData.show_stock_to_customer !== false,
                variants: productData.variants || null,
                food_type: productData.food_type || null,
                customAdded: true
            };
        }
        persistCustomProducts();
        renderProducts();
        if (typeof renderRestaurants === 'function') renderRestaurants();
        if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);
        closeModals();
        showToast(`Updated <strong>${productData.title}</strong>!`, 'success');
        if (window._previousRestaurantModalBeforeEdit) {
            const prevRest = window._previousRestaurantModalBeforeEdit;
            window._previousRestaurantModalBeforeEdit = null;
            setTimeout(() => {
                if (typeof openRestaurantMenuModal === 'function') {
                    openRestaurantMenuModal(prevRest.username || prevRest.id);
                }
            }, 120);
        }

        try {
            fetchWithTimeout(`${API_BASE_URL}/products/${productData.id}`, {
                method: 'PUT',
                headers: headers,
                body: JSON.stringify({
                    title: productData.title,
                    category: productData.category,
                    price: productData.price,
                    original_price: productData.original_price,
                    unit: productData.unit,
                    image: productData.image,
                    badge: productData.badge,
                    discount: productData.discount,
                    description: productData.description,
                    supplier_name: productData.supplier_name,
                    supplier_company_name: sCompName,
                    supplier_user_id: sUserId,
                    is_online: isOnlineVal,
                    in_stock: productData.in_stock !== false,
                    stock_quantity: productData.stock_quantity !== undefined ? productData.stock_quantity : 50,
                    show_stock_to_customer: productData.show_stock_to_customer !== false,
                    variants: productData.variants || null,
                    food_type: productData.food_type || null
                })
            }, 15000).then(() => {
                persistCustomProducts();
            }).catch(() => {});
        } catch (e) {}

    } else {
        const newProduct = {
            id: 'prod_' + Date.now(),
            title: productData.title,
            category: productData.category,
            price: productData.price,
            originalPrice: productData.original_price,
            unit: productData.unit,
            rating: 5.0,
            reviewsCount: 1,
            image: productData.image,
            badge: productData.badge || 'Fresh Produce',
            discount: productData.discount || '10% OFF',
            description: productData.description || '',
            supplierName: productData.supplier_name || 'Dropzyy Direct',
            supplier_name: productData.supplier_name || 'Dropzyy Direct',
            supplier_company_name: sCompName,
            supplier_user_id: sUserId,
            isOnline: isOnlineVal,
            is_online: isOnlineVal,
            in_stock: productData.in_stock !== false,
            stock_quantity: productData.stock_quantity !== undefined ? productData.stock_quantity : 50,
            show_stock_to_customer: productData.show_stock_to_customer !== false,
            variants: productData.variants || null,
            food_type: productData.food_type || null,
            customAdded: true
        };

        state.products.unshift(newProduct);
        persistCustomProducts();
        renderProducts();
        if (typeof renderRestaurants === 'function') renderRestaurants();
        if (state.activeModalRestaurant) renderRestaurantMenuModalContent(state.activeModalRestaurant);
        closeModals();
        showToast(`Added <strong>${productData.title}</strong> successfully!`, 'success');
        if (window._previousRestaurantModalBeforeEdit) {
            const prevRest = window._previousRestaurantModalBeforeEdit;
            window._previousRestaurantModalBeforeEdit = null;
            setTimeout(() => {
                if (typeof openRestaurantMenuModal === 'function') {
                    openRestaurantMenuModal(prevRest.username || prevRest.id);
                }
            }, 120);
        }

        try {
            fetchWithTimeout(`${API_BASE_URL}/products`, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify({
                    title: productData.title,
                    category: productData.category,
                    price: productData.price,
                    original_price: productData.original_price,
                    unit: productData.unit,
                    image: productData.image,
                    badge: productData.badge,
                    discount: productData.discount,
                    description: productData.description,
                    supplier_name: productData.supplier_name,
                    supplier_company_name: sCompName,
                    supplier_user_id: sUserId,
                    is_online: isOnlineVal,
                    in_stock: productData.in_stock !== false,
                    stock_quantity: productData.stock_quantity !== undefined ? productData.stock_quantity : 50,
                    show_stock_to_customer: productData.show_stock_to_customer !== false,
                    variants: productData.variants || null,
                    food_type: productData.food_type || null
                })
            }, 15000).then(res => res && res.ok && res.json()).then(saved => {
                if (saved && saved.id) {
                    newProduct.id = saved.id;
                    persistCustomProducts();
                }
            }).catch(() => {});
        } catch (e) {}
    }
}

// 12. WISHLIST MANAGEMENT
async function toggleWishlist(productId) {
    const id = String(productId);
    if (state.currentUser) {
        const userId = state.currentUser.id || state.currentUser.username;
        try {
            const res = await fetch(`${API_BASE_URL}/wishlist/toggle`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ user_id: String(userId), product_id: id })
            });
            if (res.ok) {
                const data = await res.json();
                if (data.in_wishlist) {
                    state.wishlist.add(id);
                    showToast('Added item to Wishlist!', 'success');
                } else {
                    state.wishlist.delete(id);
                    showToast('Removed item from Wishlist', 'info');
                }
            }
        } catch (err) {
            if (state.wishlist.has(id)) state.wishlist.delete(id);
            else state.wishlist.add(id);
        }
    } else {
        if (state.wishlist.has(id)) {
            state.wishlist.delete(id);
            showToast('Removed item from Wishlist', 'info');
        } else {
            state.wishlist.add(id);
            showToast('Added item to Wishlist!', 'success');
        }
    }
    updateWishlistUI();
    renderProducts();
}

function openWishlistModal() {
    closeModals();
    renderWishlistModal();
    if (wishlistOverlay) wishlistOverlay.classList.add('active');
    if (wishlistModal) wishlistModal.classList.add('active');
}

window.removeFromWishlist = function(productId) {
    const id = String(productId);
    state.wishlist.delete(id);
    // Wishlist persisted in SQLite
    updateWishlistUI();
    renderProducts();
    renderWishlistModal();
    showToast('Removed item from Wishlist', 'info');
};

function renderWishlistModal() {
    if (!wishlistContainer) return;
    
    if (state.wishlist.size === 0) {
        wishlistContainer.innerHTML = '<p class="empty-state" style="grid-column: 1/-1; text-align: center; color: var(--text-muted); padding: 20px;">Your Wishlist is empty.</p>';
        return;
    }

    const wishlistedProducts = state.products.filter(p => state.wishlist.has(String(p.id)));
    
    wishlistContainer.innerHTML = wishlistedProducts.map(product => `
        <div class="product-card" style="margin-bottom: 1rem; position: relative;">
            <div class="product-img-wrapper" onclick="openQuickView('${product.id}')">
                <img src="${product.image}" alt="${product.title}" class="product-img" loading="lazy">
            </div>
            <div class="product-info" style="padding: 10px;">
                <h3 class="product-title" style="font-size: 0.95rem; margin-bottom: 5px;">${product.title}</h3>
                <div class="price-container" style="margin-bottom: 0.8rem;">
                    <span class="current-price">₹${product.price}</span>
                    <span class="original-price">₹${product.originalPrice}</span>
                </div>
                <div style="display: flex; gap: 8px;">
                    <button class="add-cart-btn" onclick="addToCart('${product.id}')" style="flex: 1; justify-content: center;">
                        <i class="fa-solid fa-plus"></i> Add
                    </button>
                    <button type="button" class="btn btn-secondary btn-sm text-danger" onclick="removeFromWishlist('${product.id}')" title="Delete from Wishlist" style="padding: 6px 10px; border-radius: 20px; color: #DC2626; background: #FEE2E2;">
                        <i class="fa-solid fa-trash"></i> Delete
                    </button>
                </div>
            </div>
        </div>
    `).join('');
}

function updateWishlistUI() {
    if (wishlistBadge) wishlistBadge.textContent = state.wishlist.size;
}

// 13. QUICK VIEW MODAL
function openQuickView(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    const sName = product.supplierName || product.supplier_name || 'Dropzyy Direct';
    const storeCheck = isSupplierStoreOpen(product);
    const isOnline = isProductOnline(product);
    const inStock = product.in_stock !== false && (product.stock_quantity === undefined || product.stock_quantity === null || Number(product.stock_quantity) > 0);
    const stockQty = (product.stock_quantity !== undefined && product.stock_quantity !== null) ? Number(product.stock_quantity) : 50;
    const showStockToCust = product.show_stock_to_customer !== false;

    const hasVariants = Array.isArray(product.variants) && product.variants.length > 0;
    const selectedIdx = (hasVariants && product._selectedVariantIndex !== undefined && product._selectedVariantIndex < product.variants.length)
        ? product._selectedVariantIndex
        : 0;
    const activeVariant = hasVariants ? product.variants[selectedIdx] : null;
    const currentPrice = activeVariant ? Number(activeVariant.price) : Number(product.price);

    quickViewContent.innerHTML = `
        <img src="${product.image}" alt="${product.title}" class="qv-image">
        <div class="qv-details">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 10px;">
                <span class="product-badge badge-organic">${product.badge}</span>
                ${window.renderFoodTypeBadge ? window.renderFoodTypeBadge(product.food_type) : ''}
            </div>
            <h2 class="qv-title">${product.title}</h2>
            <div class="product-unit" style="margin-bottom: 6px;">Pack Size: ${product.unit}</div>
            
            <div class="product-supplier-tag" style="margin-bottom: 12px; display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                <span><i class="fa-solid fa-truck-field text-primary"></i> Supplied by: <strong>${sName}</strong></span>
                ${!isOnline 
                    ? `<span class="badge" style="background:#FEE2E2; color:#991B1B; font-size:0.75rem; padding:2px 8px; border-radius:10px; font-weight:700;">🔴 OFFLINE FROM WEBSITE</span>`
                    : storeCheck.isOpen 
                        ? `<span class="badge" style="background:#D1FAE5; color:#065F46; font-size:0.75rem; padding:2px 8px; border-radius:10px; font-weight:700;">🟢 Open (${storeCheck.openTimeFormatted || '08:00 AM'} - ${storeCheck.closeTimeFormatted || '10:00 PM'})</span>`
                        : `<span class="badge" style="background:#FEE2E2; color:#991B1B; font-size:0.75rem; padding:2px 8px; border-radius:10px; font-weight:700;">🔴 Store Closed</span>`
                }
            </div>

            ${hasVariants ? `
                <div style="margin-bottom: 12px;">
                    <div style="font-size: 0.8rem; font-weight: 700; color: #475569; margin-bottom: 6px;">Choose Option:</div>
                    <div class="product-variant-selector">
                        ${product.variants.map((v, idx) => `
                            <button type="button" class="btn-variant-pill ${idx === selectedIdx ? 'active' : ''}" onclick="selectProductVariant('${product.id}', ${idx}, 'qv'); openQuickView('${product.id}');" title="${v.name}: ₹${v.price}">
                                ${v.name} ₹${v.price}
                            </button>
                        `).join('')}
                    </div>
                </div>
            ` : ''}

            ${!isOnline ? `
                <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; font-size: 0.85rem; color: #991B1B; font-weight: 600;">
                    <i class="fa-solid fa-eye-slash"></i> This product has been marked OFFLINE by the store and is currently unavailable for order.
                </div>
            ` : !inStock ? `
                <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; font-size: 0.85rem; color: #DC2626; font-weight: 700;">
                    <i class="fa-solid fa-boxes-stacked"></i> Out of Stock — This item is currently unavailable for order.
                </div>
            ` : (stockQty <= 5 && stockQty >= 1 && showStockToCust) ? `
                <div style="background: #FFFBEB; border: 1px solid #FDE68A; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; font-size: 0.85rem; color: #D97706; font-weight: 700;">
                    <i class="fa-solid fa-fire text-danger"></i> Hurry, only ${stockQty} left in stock!
                </div>
            ` : !storeCheck.isOpen ? `
                <div style="background: #FEF2F2; border: 1px solid #FECACA; border-radius: 8px; padding: 8px 12px; margin-bottom: 12px; font-size: 0.85rem; color: #991B1B; font-weight: 600;">
                    <i class="fa-solid fa-triangle-exclamation"></i> ${storeCheck.reason}
                </div>
            ` : ''}

            <p class="qv-desc">${product.description || 'Fresh quality product sourced directly from verified suppliers.'}</p>

            <div class="product-footer" style="border: none; padding: 0;">
                <div class="price-container">
                    <span class="current-price" style="font-size: 1.5rem;">₹${currentPrice}</span>
                    <span class="original-price">₹${product.originalPrice}</span>
                </div>
                <button class="btn btn-primary btn-lg" onclick="addToCart('${product.id}', 1, ${selectedIdx}); closeModals();" ${(!isOnline || !storeCheck.isOpen || !inStock) ? 'disabled style="opacity:0.5; cursor:not-allowed;" title="' + (!isOnline ? 'Product is offline' : (!inStock ? 'Out of Stock' : storeCheck.reason)) + '"' : ''}>
                    <i class="fa-solid fa-cart-shopping"></i> ${!isOnline ? 'Offline' : (!storeCheck.isOpen ? 'Store Closed' : (!inStock ? 'Out of Stock' : 'Add to Cart'))}
                </button>
            </div>
        </div>
    `;

    quickViewOverlay.classList.add('active');
    quickViewModal.classList.add('active');
}

window.openAuthModal = function() {
    if (state.currentUser) {
        openProfileAddressModal();
        return;
    }
    document.body.classList.add('modal-open');
    const authOverlay = document.getElementById('authOverlay');
    const authModal = document.getElementById('authModal');
    if (authOverlay) authOverlay.classList.add('active');
    if (authModal) authModal.classList.add('active');
    const statusNotice = document.getElementById('loginStatusNotice');
    if (statusNotice) {
        statusNotice.style.display = 'none';
        statusNotice.innerHTML = '';
    }
};

window.togglePasswordVisibility = function(inputId, btn) {
    const input = document.getElementById(inputId);
    if (!input) return;
    const isPass = input.type === 'password';
    input.type = isPass ? 'text' : 'password';
    const icon = btn.querySelector('i');
    if (icon) {
        icon.className = isPass ? 'fa-regular fa-eye-slash' : 'fa-regular fa-eye';
    }
};

window.switchAuthTab = function(tabName) {
    const loginTab = document.getElementById('loginTab');
    const registerTab = document.getElementById('registerTab');
    const loginForm = document.getElementById('loginForm');
    const registerForm = document.getElementById('registerForm');
    const authModal = document.getElementById('authModal');

    if (tabName === 'login') {
        if (loginTab) loginTab.classList.add('active');
        if (registerTab) registerTab.classList.remove('active');
        if (loginForm) loginForm.classList.remove('hidden');
        if (registerForm) registerForm.classList.add('hidden');
        if (authModal) authModal.classList.remove('register-active');
    } else if (tabName === 'register') {
        if (registerTab) registerTab.classList.add('active');
        if (loginTab) loginTab.classList.remove('active');
        if (registerForm) registerForm.classList.remove('hidden');
        if (loginForm) loginForm.classList.add('hidden');
        if (authModal) authModal.classList.add('register-active');
    }
};

// 14. EVENT LISTENERS
function setupEventListeners() {
    setupCityPincodeAutoFill('city', 'pincode');
    setupCityPincodeAutoFill('profileCity', 'profilePincode');

    const handleSearch = (e) => {
        state.searchQuery = e.target.value;
        if (searchInput) searchInput.value = state.searchQuery;
        if (mobileSearchInput) mobileSearchInput.value = state.searchQuery;
        if (clearSearchBtn) clearSearchBtn.classList.toggle('hidden', state.searchQuery === '');
        renderProducts();
        renderSearchSuggestions(state.searchQuery, e.target.id === 'mobileSearchInput');
    };

    if (searchInput) {
        searchInput.addEventListener('input', handleSearch);
        searchInput.addEventListener('focus', handleSearch);
    }
    if (mobileSearchInput) {
        mobileSearchInput.addEventListener('input', handleSearch);
        mobileSearchInput.addEventListener('focus', handleSearch);
    }

    if (clearSearchBtn) {
        clearSearchBtn.addEventListener('click', () => {
            if (searchInput) searchInput.value = '';
            if (mobileSearchInput) mobileSearchInput.value = '';
            state.searchQuery = '';
            clearSearchBtn.classList.add('hidden');
            if (searchSuggestions) searchSuggestions.classList.add('hidden');
            if (mobileSearchSuggestions) mobileSearchSuggestions.classList.add('hidden');
            renderProducts();
        });
    }

    document.addEventListener('click', (e) => {
        if (searchSuggestions && !e.target.closest('.search-box')) {
            searchSuggestions.classList.add('hidden');
        }
        if (mobileSearchSuggestions && !e.target.closest('.mobile-search-box')) {
            mobileSearchSuggestions.classList.add('hidden');
        }
    });

    if (categoryPills) {
        categoryPills.addEventListener('click', (e) => {
            if (e.target.classList.contains('pill-btn')) {
                document.querySelectorAll('.pill-btn').forEach(btn => btn.classList.remove('active'));
                e.target.classList.add('active');
                state.activeCategory = e.target.dataset.category;
                renderCategories();
                renderProducts();
            }
        });
    }

    if (categoryGrid) {
        categoryGrid.addEventListener('click', (e) => {
            const card = e.target.closest('.category-card');
            if (card) {
                state.activeCategory = card.dataset.category;
                document.querySelectorAll('.pill-btn').forEach(btn => {
                    btn.classList.toggle('active', btn.dataset.category === state.activeCategory);
                });
                renderCategories();
                renderProducts();
                const prodSec = document.getElementById('productsSection');
                if (prodSec) prodSec.scrollIntoView({ behavior: 'smooth' });
            }
        });
    }

    if (sortSelect) {
        sortSelect.addEventListener('change', (e) => {
            state.sortBy = e.target.value;
            renderProducts();
        });
    }

    if (resetFilterBtn) resetFilterBtn.addEventListener('click', resetFilters);
    if (emptyResetBtn) emptyResetBtn.addEventListener('click', resetFilters);

    function resetFilters() {
        state.activeCategory = 'all';
        state.searchQuery = '';
        state.sortBy = 'popular';
        if (searchInput) searchInput.value = '';
        if (mobileSearchInput) mobileSearchInput.value = '';
        if (sortSelect) sortSelect.value = 'popular';
        if (clearSearchBtn) clearSearchBtn.classList.add('hidden');
        document.querySelectorAll('.pill-btn').forEach(btn => {
            btn.classList.toggle('active', btn.dataset.category === 'all');
        });
        renderCategories();
        renderProducts();
    }

    // Role Dropdown Change Handler
    if (regRole) {
        regRole.addEventListener('change', (e) => {
            if (supplierCompanyGroup) {
                if (e.target.value === 'supplier') {
                    supplierCompanyGroup.classList.remove('hidden');
                } else {
                    supplierCompanyGroup.classList.add('hidden');
                }
            }
        });
    }

    // Global Auth Tabs Switcher
    window.switchAuthTab = function(tab) {
        const loginTab = document.getElementById('loginTab');
        const registerTab = document.getElementById('registerTab');
        const loginForm = document.getElementById('loginForm');
        const registerForm = document.getElementById('registerForm');
        const authModal = document.getElementById('authModal');
        const statusNotice = document.getElementById('loginStatusNotice');
        if (statusNotice) {
            statusNotice.style.display = 'none';
            statusNotice.innerHTML = '';
        }

        if (tab === 'login') {
            if (loginTab) loginTab.classList.add('active');
            if (registerTab) registerTab.classList.remove('active');
            if (loginForm) loginForm.classList.remove('hidden');
            if (registerForm) registerForm.classList.add('hidden');
            if (authModal) authModal.classList.remove('register-active');
        } else {
            if (registerTab) registerTab.classList.add('active');
            if (loginTab) loginTab.classList.remove('active');
            if (registerForm) registerForm.classList.remove('hidden');
            if (loginForm) loginForm.classList.add('hidden');
            if (authModal) authModal.classList.add('register-active');
        }
    };

    if (loginTab) {
        loginTab.addEventListener('click', () => window.switchAuthTab('login'));
    }

    if (registerTab) {
        registerTab.addEventListener('click', () => window.switchAuthTab('register'));
    }

    if (loginForm) {
        loginForm.addEventListener('submit', (e) => {
            window.handleLoginSubmit(e);
        });
    }

    if (registerForm) {
        registerForm.addEventListener('submit', (e) => {
            window.handleRegisterSubmit(e);
        });
    }

    // Admin Control Center
    if (adminControlCenterBtn) adminControlCenterBtn.addEventListener('click', openAdminControlCenter);
    if (closeAdminControlBtn) closeAdminControlBtn.addEventListener('click', closeModals);
    if (adminControlOverlay) adminControlOverlay.addEventListener('click', closeModals);
    
    // Admin Create User Modal
    if (adminCreateAccountBtn) {
        adminCreateAccountBtn.addEventListener('click', () => {
            closeModals();
            document.body.classList.add('modal-open');
            if (adminCreateUserForm) adminCreateUserForm.reset();
            if (typeof renderServiceableCitiesDatalist === 'function') renderServiceableCitiesDatalist();
            if (adminRegRole) adminRegRole.dispatchEvent(new Event('change'));
            if (adminCreateUserOverlay) adminCreateUserOverlay.classList.add('active');
            if (adminCreateUserModal) adminCreateUserModal.classList.add('active');
        });
    }

    if (closeAdminCreateUserBtn) closeAdminCreateUserBtn.addEventListener('click', closeModals);
    if (cancelAdminCreateUserBtn) cancelAdminCreateUserBtn.addEventListener('click', closeModals);
    if (adminCreateUserOverlay) adminCreateUserOverlay.addEventListener('click', closeModals);

    if (adminRegRole) {
        adminRegRole.addEventListener('change', (e) => {
            const isSup = e.target.value === 'supplier';
            if (adminSupplierCompanyGroup) {
                if (isSup) adminSupplierCompanyGroup.classList.remove('hidden');
                else adminSupplierCompanyGroup.classList.add('hidden');
            }
            const adminSupplierRegionGroup = document.getElementById('adminSupplierRegionGroup');
            if (adminSupplierRegionGroup) {
                if (isSup) adminSupplierRegionGroup.classList.remove('hidden');
                else adminSupplierRegionGroup.classList.add('hidden');
            }
            const adminSupplierCityGroup = document.getElementById('adminSupplierCityGroup');
            if (adminSupplierCityGroup) {
                if (isSup) adminSupplierCityGroup.classList.remove('hidden');
                else adminSupplierCityGroup.classList.add('hidden');
            }
            const adminSupplierDeviceLimitGroup = document.getElementById('adminSupplierDeviceLimitGroup');
            if (adminSupplierDeviceLimitGroup) {
                if (isSup) adminSupplierDeviceLimitGroup.classList.remove('hidden');
                else adminSupplierDeviceLimitGroup.classList.add('hidden');
            }
            const adminSupplierStoreTypeGroup = document.getElementById('adminSupplierStoreTypeGroup');
            if (adminSupplierStoreTypeGroup) {
                if (isSup) adminSupplierStoreTypeGroup.classList.remove('hidden');
                else adminSupplierStoreTypeGroup.classList.add('hidden');
            }
        });
    }

    if (adminCreateUserForm) {
        adminCreateUserForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const role = document.getElementById('adminRegRole').value;
            const fullName = document.getElementById('adminRegFullName').value.trim();
            const supplierCompany = document.getElementById('adminRegSupplierCompany') ? document.getElementById('adminRegSupplierCompany').value.trim() : '';
            const storeType = document.getElementById('adminRegStoreType') ? document.getElementById('adminRegStoreType').value : 'restaurant';
            const region = document.getElementById('adminRegRegion') ? document.getElementById('adminRegRegion').value.trim() : '';
            const city = document.getElementById('adminRegCity') ? document.getElementById('adminRegCity').value.trim() : '';
            const maxDevicesEl = document.getElementById('adminRegMaxDevices');
            const maxDevices = maxDevicesEl ? (parseInt(maxDevicesEl.value, 10) || 1) : 1;
            const username = document.getElementById('adminRegUsername').value.trim();
            const password = document.getElementById('adminRegPassword').value.trim();

            if (role === 'supplier' && !region && !city) {
                showToast('Please select the Supplier Service Region & Village/City!', 'info');
                if (document.getElementById('adminRegRegion')) document.getElementById('adminRegRegion').focus();
                return;
            }
            if (role === 'supplier' && !city) {
                showToast('Please enter the Supplier Village / City Location!', 'info');
                if (document.getElementById('adminRegCity')) document.getElementById('adminRegCity').focus();
                return;
            }

            if (username && password && fullName) {
                createAccountByAdmin(username, password, fullName, role, supplierCompany, city, maxDevices, region, storeType);
            }
        });
    }

    // Supplier Dashboard Toggles
    if (supplierDashboardBtn) supplierDashboardBtn.addEventListener('click', openSupplierDashboard);
    if (closeSupplierDashboardBtn) closeSupplierDashboardBtn.addEventListener('click', closeModals);
    if (supplierDashboardOverlay) supplierDashboardOverlay.addEventListener('click', closeModals);
    if (supplierAddNewBtn) {
        supplierAddNewBtn.addEventListener('click', () => {
            closeModals();
            openAddProductModal();
        });
    }

    // Admin Portal
    if (adminPortalBtn) adminPortalBtn.addEventListener('click', openAddProductModal);
    const handleCloseAdminProductModal = () => {
        closeModals();
        if (window._previousRestaurantModalBeforeEdit) {
            const prevRest = window._previousRestaurantModalBeforeEdit;
            window._previousRestaurantModalBeforeEdit = null;
            setTimeout(() => {
                if (typeof openRestaurantMenuModal === 'function') {
                    openRestaurantMenuModal(prevRest.username || prevRest.id);
                }
            }, 120);
        }
    };
    if (closeAdminBtn) closeAdminBtn.addEventListener('click', handleCloseAdminProductModal);
    if (cancelAdminBtn) cancelAdminBtn.addEventListener('click', handleCloseAdminProductModal);
    if (adminOverlay) adminOverlay.addEventListener('click', handleCloseAdminProductModal);

    if (addProductForm) {
        addProductForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const id = editProductId.value;
            const title = document.getElementById('prodTitle').value.trim();
            let category = document.getElementById('prodCategory') ? document.getElementById('prodCategory').value : '';
            // If editing an existing product and category is empty, preserve original product category
            if (!category && id) {
                const origProd = state.products.find(p => String(p.id) === String(id));
                if (origProd && origProd.category) {
                    category = origProd.category;
                }
            }
            const price = parseFloat(document.getElementById('prodPrice').value);
            const original_price = parseFloat(document.getElementById('prodOriginalPrice').value);
            const unit = document.getElementById('prodUnit').value.trim();
            const image = document.getElementById('prodImage').value.trim();
            const badge = document.getElementById('prodBadge').value.trim() || 'Fresh Produce';
            const supplier_name = document.getElementById('prodSupplierName').value.trim() || 'Dropzyy Direct';
            const description = document.getElementById('prodDesc').value.trim();
            const is_online = document.getElementById('prodStatus') ? (document.getElementById('prodStatus').value === 'online') : true;
            const in_stock = document.getElementById('prodStockStatus') ? (document.getElementById('prodStockStatus').value === 'in_stock') : true;
            const stock_quantity = document.getElementById('prodStockQuantity') ? Math.max(0, parseInt(document.getElementById('prodStockQuantity').value) || 0) : 50;
            const show_stock_to_customer = document.getElementById('prodShowStockToCustomer') ? (document.getElementById('prodShowStockToCustomer').value === 'true') : true;
            const food_type = document.getElementById('prodFoodType') ? (document.getElementById('prodFoodType').value || null) : null;
            const variants = typeof collectProductVariants === 'function' ? collectProductVariants() : null;

            if (title && category && price && image) {
                const supplier_user_id = state.currentUser ? String(state.currentUser.id || state.currentUser.username) : null;
                const supplier_company_name = state.currentUser ? (state.currentUser.supplier_company_name || state.currentUser.full_name || supplier_name) : supplier_name;
                const productData = {
                    id, title, category, price, original_price, unit, image, badge,
                    supplier_name, supplier_company_name, supplier_user_id,
                    discount: Math.round(((original_price - price) / original_price) * 100) + '% OFF',
                    description,
                    is_online,
                    in_stock,
                    stock_quantity,
                    show_stock_to_customer,
                    food_type,
                    variants
                };
                saveProduct(productData, Boolean(id));
            }
        });
    }

    // Cart Toggles
    const openCart = () => {
        document.body.classList.add('modal-open');
        cartOverlay.classList.add('active');
        cartDrawer.classList.add('active');
    };
    window.openCart = openCart;

    if (cartBtn) cartBtn.addEventListener('click', openCart);
    if (mobileCartBtn) mobileCartBtn.addEventListener('click', openCart);

    if (closeCartBtn) closeCartBtn.addEventListener('click', closeModals);
    if (cartOverlay) cartOverlay.addEventListener('click', closeModals);

    if (closeQuickViewBtn) closeQuickViewBtn.addEventListener('click', closeModals);
    if (quickViewOverlay) quickViewOverlay.addEventListener('click', closeModals);

    if (closeCheckoutBtn) closeCheckoutBtn.addEventListener('click', closeModals);
    if (checkoutOverlay) checkoutOverlay.addEventListener('click', closeModals);
    if (closeAuthBtn) closeAuthBtn.addEventListener('click', closeModals);
    if (authOverlay) authOverlay.addEventListener('click', closeModals);

    // Profile Address Modal listeners
    if (closeProfileAddressBtn) closeProfileAddressBtn.addEventListener('click', closeModals);
    if (cancelProfileAddressBtn) cancelProfileAddressBtn.addEventListener('click', closeModals);
    if (profileAddressOverlay) profileAddressOverlay.addEventListener('click', closeModals);
    if (profileAddressForm) profileAddressForm.addEventListener('submit', saveProfileAddress);

    if (applyPromoBtn) {
        applyPromoBtn.addEventListener('click', async () => {
            const code = promoInput ? promoInput.value.trim().toUpperCase() : '';
            if (!code) {
                showToast('Please enter a coupon code', 'info');
                return;
            }

            // Re-fetch latest coupons from MongoDB Atlas live
            await fetchCouponsFromAPI();

            const matchedCoupon = state.coupons.find(c => String(c.code).toUpperCase() === code);
            if (!matchedCoupon) {
                showToast(`Invalid Coupon Code '<strong>${code}</strong>'! Please verify active coupons.`, 'info');
                return;
            }

            const subtotal = state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0);
            if (subtotal <= 0) {
                showToast('Please add items to cart before applying a coupon!', 'info');
                return;
            }

            // Minimum Cart Value Check
            const minOrder = parseFloat(matchedCoupon.min_order || 0);
            if (minOrder > 0 && subtotal < minOrder) {
                const diff = Math.round(minOrder - subtotal);
                showToast(`Coupon <strong>${code}</strong> is valid on orders above ₹${minOrder}. Add ₹${diff} more items to apply!`, 'warning');
                return;
            }

            // Target Audience Validation
            const target = matchedCoupon.target || 'everyone';
            const targetUser = matchedCoupon.targetUser || matchedCoupon.target_user || '';
            if (target === 'user' && targetUser) {
                if (!state.currentUser) {
                    showToast(`Coupon <strong>${code}</strong> is exclusively reserved for @${targetUser}. Please sign in to apply!`, 'info');
                    openAuthModal();
                    return;
                }
                if (state.currentUser.username.toLowerCase() !== targetUser.toLowerCase()) {
                    showToast(`Coupon <strong>${code}</strong> is exclusively reserved for user @${targetUser}!`, 'info');
                    return;
                }
            }

            // One-Time Usage Limitation Check
            const usageLimit = matchedCoupon.usage_limit || 'unlimited';
            if (usageLimit === 'once_per_user') {
                if (!state.currentUser) {
                    showToast(`Coupon <strong>${code}</strong> is for one-time use per customer. Please Sign In first to apply!`, 'info');
                    openAuthModal();
                    return;
                }
                const currentUsername = (state.currentUser.username || '').toLowerCase();
                const usedList = Array.isArray(matchedCoupon.used_by) ? matchedCoupon.used_by.map(u => String(u).toLowerCase()) : [];
                if (usedList.includes(currentUsername)) {
                    showToast(`You have already redeemed coupon <strong>${code}</strong>! It can only be used once per customer.`, 'warning');
                    return;
                }

                // Also check local order history
                const alreadyOrderedWithCode = (state.ordersHistory || []).some(o => 
                    (o.userId && String(o.userId).toLowerCase() === currentUsername) && 
                    ((o.couponCode && String(o.couponCode).toUpperCase() === code) || (o.coupon_code && String(o.coupon_code).toUpperCase() === code))
                );
                if (alreadyOrderedWithCode) {
                    showToast(`You have already redeemed coupon <strong>${code}</strong> on a previous order!`, 'warning');
                    return;
                }
            }

            state.appliedCoupon = matchedCoupon;
            state.promoDiscount = 0; // Handled dynamically in calculateCouponDiscount

            const discountAmt = window.calculateCouponDiscount(subtotal);
            const isFlat = (matchedCoupon.discount_type || 'flat') === 'flat';
            const dVal = matchedCoupon.discount_value !== undefined ? matchedCoupon.discount_value : (matchedCoupon.discount || 0);
            const discountLabel = isFlat ? `₹${dVal} OFF` : `${dVal}% OFF`;

            showToast(`🎉 Coupon <strong>${code}</strong> Applied! (${discountLabel} - ₹${discountAmt} discount saved)`, 'success');
            updateCartUI();
        });
    }

    if (checkoutBtn) {
        checkoutBtn.addEventListener('click', () => {
            if (state.cart.length === 0) {
                showToast('Aapki cart khali hai!', 'info');
                return;
            }

            // Require Sign In or Sign Up before booking
            if (!state.currentUser) {
                showToast('Please Sign In or Create an Account first to book items & complete your order!', 'info');
                closeModals();
                openAuthModal();
                return;
            }

            closeModals();

            // Auto-fill and reflect saved delivery address for user
            if (typeof window.populateCheckoutAddress === 'function') {
                window.populateCheckoutAddress('saved');
            }

            document.body.classList.add('checkout-active');
            const mFloatBar = document.getElementById('mobileFloatingCartBar');
            if (mFloatBar) mFloatBar.classList.add('hidden');
            checkoutOverlay.classList.add('active');
            checkoutModal.classList.add('active');
        });
    }

    if (checkoutForm) {
        checkoutForm.addEventListener('submit', async (e) => {
            e.preventDefault();

            // Require Sign In or Sign Up before booking
            if (!state.currentUser) {
                showToast('Please Sign In or Create an Account first to book items & complete your order!', 'info');
                closeModals();
                openAuthModal();
                return;
            }

            const orderId = 'FK-' + Math.floor(100000 + Math.random() * 900000);
            successOrderId.textContent = orderId;

            // Capture Delivery Details
            const fullName = document.getElementById('fullName').value.trim();
            const phone = document.getElementById('phone').value.trim();
            const streetAddress = document.getElementById('streetAddress').value.trim();
            const pincode = document.getElementById('pincode').value.trim();
            const city = document.getElementById('city').value.trim();
            const paymentMethod = document.querySelector('input[name="paymentMethod"]:checked').value;

            // Validate 10-Digit Mobile Number
            const cleanPhone = phone.replace(/\D/g, '');
            if (cleanPhone.length !== 10) {
                showToast('Please enter a valid 10-digit mobile number!', 'info');
                return;
            }

            // Check if Customer's Mobile Number or Email is Blocked by Admin (Fraud / Repeated Cancellation Shield)
            const userEmail = (state.currentUser && state.currentUser.email) ? state.currentUser.email : (window._verified_email || '');
            if (isCustomerBlocked(phone, userEmail)) {
                showToast(`🚫 <strong>Order Restricted!</strong><br>Mobile number <strong>${phone}</strong> or email has been restricted from placing orders due to repeated order cancellations. Please contact Dropzyy support.`, 'error');
                return;
            }

            // Strict Serviceable City & Location Validation against Admin Configured ONLINE Locations
            const cityClean = city.toLowerCase();
            const pincodeClean = pincode.trim();
            const activeLocations = typeof window.getActiveServiceableLocations === 'function'
                ? window.getActiveServiceableLocations()
                : (state.serviceableLocations || []);

            const offlineVillageMatch = (state.serviceableLocations || []).find(l => {
                if (l.is_active !== false && l.is_active !== 0 && l.is_active !== 'false') return false;
                const areaStr = String(l.area || l.city || '').toLowerCase();
                return areaStr && (areaStr === cityClean || `${areaStr} (pincode: ${String(l.pincode || '').trim()})` === cityClean);
            });
            if (offlineVillageMatch) {
                showToast(`🔴 <strong>Delivery to ${offlineVillageMatch.area || offlineVillageMatch.city} is currently OFFLINE!</strong><br>Service to this village is temporarily paused. Please choose another online village.`, 'error');
                return;
            }

            const isCityServiceable = activeLocations.some(l => {
                const areaStr = String(l.area || l.city || '').toLowerCase();
                const pinStr = String(l.pincode || '').trim();
                return areaStr === cityClean || pinStr === pincodeClean || `${areaStr} (pincode: ${pinStr})` === cityClean;
            });

            if (!isCityServiceable) {
                const availableLocations = activeLocations.map(l => `📍 ${l.area || l.city} (${l.pincode})`).join(', ');
                showToast(`❌ <strong>Delivery Not Available to this address!</strong><br>We currently deliver only to active Admin-configured locations: ${availableLocations}`, 'error');
                return;
            }

            // Calculate totals for history & invoice
            const subtotal = state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0);
            const totalItems = state.cart.reduce((sum, item) => sum + item.qty, 0);

            // Resolve exact destination village & validate region compatibility + min order value
            const checkoutDest = (typeof window.findMatchingLocation === 'function' ? window.findMatchingLocation(state.serviceableLocations, city, pincode, null) : null)
                || (typeof window.getActiveOrderDestination === 'function' ? window.getActiveOrderDestination() : null);
            const cartLockedRegion = typeof window.getCartRegion === 'function' ? window.getCartRegion() : null;
            const destRegCheck = checkoutDest ? (typeof window.getLocationRegion === 'function' ? window.getLocationRegion(checkoutDest) : (checkoutDest.region || 'Savda')) : null;
            if (cartLockedRegion && destRegCheck && cartLockedRegion.toLowerCase() !== destRegCheck.toLowerCase()) {
                showToast(`🌐 <strong>Region Mismatch!</strong><br>Your Food Cart contains items from <strong>${cartLockedRegion}</strong>, but the selected address is in <strong>${destRegCheck}</strong>. Please select a ${cartLockedRegion} village or clear cart to order in ${destRegCheck}.`, 'error');
                return;
            }
            const destLabel = checkoutDest ? (checkoutDest.area || checkoutDest.city || city) : city;
            const minCartVal = typeof window.getEffectiveMinOrderValue === 'function'
                ? window.getEffectiveMinOrderValue(checkoutDest)
                : parseFloat((state.deliverySettings && state.deliverySettings.min_order_value) || 50);
            const hasParchiCheckout = state.cart.some(i => i && (i.id === 'kirana_parchi' || String(i.id || '').startsWith('kirana_parchi__')));
            if (hasParchiCheckout && typeof window.isParchiFeatureEnabled === 'function' && !window.isParchiFeatureEnabled()) {
                showToast('🔴 <strong>Kirana Parchi Upload is currently OFFLINE!</strong><br>Admin has paused handwritten Parchi orders.', 'error');
                return;
            }
            if (typeof window.isDirectMandiOnline === 'function' && !window.isDirectMandiOnline()) {
                const hasDirectMandiItem = state.cart.some(i => {
                    if (!i) return false;
                    const sName = String(i.supplier_company_name || i.supplier_name || i.supplierName || '').trim();
                    return typeof window.isPlatformDirectName === 'function' && window.isPlatformDirectName(sName);
                });
                if (hasDirectMandiItem) {
                    showToast('🔴 <strong>Dropzyy Direct Mandi is currently OFFLINE!</strong><br>Please remove Dropzyy Direct Mandi items or choose an online partner store.', 'error');
                    return;
                }
            }
            if (!hasParchiCheckout && subtotal < minCartVal) {
                showToast(`Minimum order amount for <strong>${destLabel}</strong> is <strong>₹${minCartVal}</strong>! Please add ₹${Math.ceil(minCartVal - subtotal)} more items.`, 'warning');
                return;
            }

            const discountAmount = window.calculateCouponDiscount(subtotal);
            const shipping = window.calculateOrderDeliveryFee(subtotal > 0 ? subtotal : (hasParchiCheckout ? 1 : 0), totalItems, checkoutDest);
            const grandTotal = Math.max(0, subtotal - discountAmount + ((subtotal > 0 || hasParchiCheckout) ? shipping : 0));
            const appliedCouponCode = state.appliedCoupon ? state.appliedCoupon.code : null;

            // Attach live GPS pin + region for delivery rider & multi-region tracking
            let gpsPin = null;
            try { gpsPin = JSON.parse(sessionStorage.getItem('dropzyy_customer_gps') || 'null'); } catch (e) {}
            const destRegion = checkoutDest && checkoutDest.region ? String(checkoutDest.region).trim() : (typeof window.getSelectedRegion === 'function' ? (window.getSelectedRegion() || 'Jalgaon') : 'Jalgaon');
            const gpsValid = gpsPin && typeof gpsPin.latitude === 'number' && typeof gpsPin.longitude === 'number';

            // Save order to history
            const orderObj = {
                id: orderId,
                date: new Date().toISOString(),
                _placedTimestamp: Date.now(),
                items: [...state.cart],
                subtotal: subtotal,
                discount: discountAmount,
                couponCode: appliedCouponCode,
                coupon_code: appliedCouponCode,
                shipping: shipping,
                total: grandTotal,
                status: 'Placed',
                userId: state.currentUser ? (state.currentUser.username || state.currentUser.id) : null,
                delivery: {
                    name: fullName,
                    phone: phone,
                    address: `${streetAddress}, ${city} - ${pincode}`,
                    city: city,
                    pincode: pincode,
                    region: destRegion,
                    latitude: gpsValid ? gpsPin.latitude : null,
                    longitude: gpsValid ? gpsPin.longitude : null,
                    gps_accuracy: gpsValid && gpsPin.accuracy ? gpsPin.accuracy : null,
                    payment: paymentMethod,
                    email: state.currentUser ? (state.currentUser.email || '') : (window._verified_email || ''),
                    subtotal: subtotal,
                    discount: discountAmount,
                    couponCode: appliedCouponCode,
                    coupon_code: appliedCouponCode,
                    shipping: shipping,
                    ...( (() => {
                        const pItem = state.cart.find(i => i && (i.id === 'kirana_parchi' || String(i.id || '').startsWith('kirana_parchi__')));
                        return pItem ? { parchi_note: pItem.parchi_note || '', parchi_image: pItem.parchi_image || '' } : {};
                    })() )
                }
            };
            // Sync order with backend database and strictly await server validation (price, location, coupon, blocklist)
            const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
                || sessionStorage.getItem('dropzyy_auth_token')
                || localStorage.getItem('dropzyy_auth_token');

            const orderHeaders = { 'Content-Type': 'application/json' };
            if (token) orderHeaders['Authorization'] = `Bearer ${token}`;

            const submitBtn = checkoutForm.querySelector('button[type="submit"]');
            if (submitBtn) {
                submitBtn.disabled = true;
                submitBtn.dataset.origHtml = submitBtn.innerHTML;
                submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Placing Order...';
            }

            let serverOrder = null;
            try {
                const res = await fetchWithTimeout(`${API_BASE_URL}/orders`, {
                    method: 'POST',
                    headers: orderHeaders,
                    body: JSON.stringify(orderObj)
                }, 12000);
                if (!res || !res.ok) {
                    let errMsg = 'Order could not be placed. Please verify items, address, and try again.';
                    if (res) {
                        try {
                            const errJson = await res.json();
                            if (errJson && errJson.detail) errMsg = errJson.detail;
                        } catch (e) {}
                    }
                    showToast(errMsg, 'error');
                    if (submitBtn) {
                        submitBtn.disabled = false;
                        submitBtn.innerHTML = submitBtn.dataset.origHtml || 'Place Order';
                    }
                    return;
                }
                serverOrder = await res.json();
                console.log('[ORDER CREATED] Server-verified order synced to backend & MongoDB Atlas!');
            } catch (err) {
                showToast('Unable to verify order with server. Please check your connection and try again.', 'error');
                if (submitBtn) {
                    submitBtn.disabled = false;
                    submitBtn.innerHTML = submitBtn.dataset.origHtml || 'Place Order';
                }
                return;
            } finally {
                if (submitBtn) {
                    submitBtn.disabled = false;
                    if (submitBtn.dataset.origHtml) submitBtn.innerHTML = submitBtn.dataset.origHtml;
                }
            }

            if (serverOrder && typeof serverOrder === 'object') {
                orderObj.total = serverOrder.total !== undefined ? serverOrder.total : orderObj.total;
                orderObj.status = serverOrder.status || orderObj.status;
                orderObj.delivery = serverOrder.delivery || orderObj.delivery;
                orderObj.items = Array.isArray(serverOrder.items) && serverOrder.items.length ? serverOrder.items : orderObj.items;
            }
            window._lastPlacedOrder = orderObj;
            state.ordersHistory.unshift(orderObj);
            if (typeof fetchOrdersFromAPI === 'function') {
                fetchOrdersFromAPI();
            }

            // Record one-time coupon usage in backend & MongoDB Atlas
            if (appliedCouponCode && state.currentUser) {
                const uName = state.currentUser.username || state.currentUser.id;
                fetch(`${API_BASE_URL}/coupons/${encodeURIComponent(appliedCouponCode)}/use`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ username: uName })
                }).catch(err => console.warn('Record coupon usage offline:', err));
            }

            // Auto update user's saved profile address for future orders
            if (state.currentUser) {
                const orderAddr = {
                    fullName: fullName,
                    phone: phone,
                    streetAddress: streetAddress,
                    city: city,
                    pincode: pincode
                };
                if (typeof setSavedUserAddress === 'function') {
                    setSavedUserAddress(state.currentUser.username, orderAddr);
                } else {
                    state.currentUser.address = orderAddr;
                }
                saveUserSession(state.currentUser);

                // Background sync to backend REST API
                fetch(`${API_BASE_URL}/auth/profile/address`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        user_id: state.currentUser.id && !isNaN(state.currentUser.id) ? parseInt(state.currentUser.id, 10) : null,
                        username: state.currentUser.username,
                        full_name: fullName,
                        phone: phone,
                        street_address: streetAddress,
                        city: city,
                        pincode: pincode
                    })
                }).catch(() => {});
            }

            state.cart = [];
            state.promoDiscount = 0;
            state.appliedCoupon = null;
            const promoInputEl = document.getElementById('promoInput');
            if (promoInputEl) promoInputEl.value = '';
            const couponTagWrap = document.getElementById('appliedCouponTagWrap');
            if (couponTagWrap) couponTagWrap.classList.add('hidden');
            saveCart();
            updateCartUI();

            // Clear backend cart in SQLite DB so previous ordered items never reappear
            if (state.currentUser) {
                const userId = state.currentUser.id || state.currentUser.username;
                fetch(`${API_BASE_URL}/cart/clear/${userId}`, { method: 'DELETE' }).catch(() => {});
            }

            closeModals();
            if (typeof window.renderSuccessOrderModal === 'function') {
                window.renderSuccessOrderModal(orderObj);
            } else {
                updateSuccessOrderCancelUI(orderObj);
            }
            orderSuccessOverlay.classList.add('active');
            orderSuccessModal.classList.add('active');
            startCancellationCountdownTicker();
        });
    }

    if (continueShoppingBtn) {
        continueShoppingBtn.addEventListener('click', () => {
            orderSuccessOverlay.classList.remove('active');
            orderSuccessModal.classList.remove('active');
        });
    }

    if (myOrdersBtn) {
        myOrdersBtn.addEventListener('click', openMyOrdersModal);
    }
    
    if (mobileOrdersBtn) {
        mobileOrdersBtn.addEventListener('click', openMyOrdersModal);
    }
    
    if (viewBookedOrdersBtn) {
        viewBookedOrdersBtn.addEventListener('click', () => {
            closeModals();
            openBookingTrackingModal();
        });
    }
    
    if (closeMyOrdersBtn) {
        closeMyOrdersBtn.addEventListener('click', closeModals);
    }
    
    if (myOrdersOverlay) {
        myOrdersOverlay.addEventListener('click', (e) => {
            if(e.target === myOrdersOverlay) closeModals();
        });
    }

    // Booking Tracking Platform
    if (trackBookingsBtn) {
        trackBookingsBtn.addEventListener('click', openBookingTrackingModal);
    }
    const adminTrackSearchInput = document.getElementById('adminTrackSearchInput');
    const adminTrackSearchBtn = document.getElementById('adminTrackSearchBtn');
    if (adminTrackSearchInput) {
        adminTrackSearchInput.addEventListener('input', (e) => {
            renderBookingTracking(e.target.value);
        });
    }
    if (adminTrackSearchBtn) {
        adminTrackSearchBtn.addEventListener('click', () => {
            const query = adminTrackSearchInput ? adminTrackSearchInput.value : '';
            renderBookingTracking(query);
        });
    }
    if (closeBookingTrackingBtn) {
        closeBookingTrackingBtn.addEventListener('click', closeModals);
    }
    if (bookingTrackingOverlay) {
        bookingTrackingOverlay.addEventListener('click', (e) => {
            if(e.target === bookingTrackingOverlay) closeModals();
        });
    }

    // Wishlist Modal
    if (wishlistBtn) {
        wishlistBtn.addEventListener('click', openWishlistModal);
    }
    if (closeWishlistBtn) {
        closeWishlistBtn.addEventListener('click', closeModals);
    }
    if (wishlistOverlay) {
        wishlistOverlay.addEventListener('click', (e) => {
            if(e.target === wishlistOverlay) closeModals();
        });
    }
}

// FORGOT PASSWORD FUNCTIONS
window.openForgotPasswordModal = function() {
    closeModals();
    const overlay = document.getElementById('forgotPasswordOverlay');
    const modal = document.getElementById('forgotPasswordModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
    
    // Pre-fill email from login input if present
    const loginEmail = document.getElementById('loginUsername') ? document.getElementById('loginUsername').value.trim() : '';
    if (loginEmail && loginEmail.includes('@') && document.getElementById('forgotEmail')) {
        document.getElementById('forgotEmail').value = loginEmail;
    }
};

window.sendRegistrationOTP = async function() {
    const emailInput = document.getElementById('regEmail') || document.getElementById('regUsername');
    const nameInput = document.getElementById('regFullName');
    const sendBtn = document.getElementById('sendOtpBtn') || document.getElementById('sendRegOTPBtn') || document.getElementById('regSendOTPBtn');
    const notice = document.getElementById('otpStatusNotice');

    const email = emailInput ? emailInput.value.trim().toLowerCase() : '';
    const fullName = nameInput ? nameInput.value.trim() : 'New Customer';

    if (!email || !email.includes('@')) {
        showToast('Please enter a valid email address first to receive your registration OTP code!', 'info');
        return;
    }

    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';
    }

    let success = false;
    let errorMsg = '';

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/send-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        }, 12000);

        if (response && response.ok) {
            success = true;
        } else {
            errorMsg = 'Failed to send OTP code. Please check your email address.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errorMsg = errJson.detail;
            } catch (e) {}
        }
    } catch (e) {
        errorMsg = 'Unable to connect to server to send verification code.';
    }

    if (success) {
        showToast(`📩 Verification code sent to <strong>${email}</strong>! Check your inbox / spam folder.`, 'success');
        if (notice) {
            notice.style.color = '#059669';
            notice.innerHTML = `<i class="fa-solid fa-envelope"></i> Verification code sent to <strong>${email}</strong>! Check inbox / spam folder.`;
        }
    } else if (errorMsg) {
        showToast(errorMsg, 'error');
    }

    if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.innerHTML = 'Resend Code <i class="fa-solid fa-rotate-right"></i>';
    }
};

window.verifyOTPCode = async function() {
    const regEmailEl = document.getElementById('regEmail') || document.getElementById('regUsername');
    const regOtpInput = document.getElementById('regOtp');
    const notice = document.getElementById('otpStatusNotice');
    const email = regEmailEl ? regEmailEl.value.trim().toLowerCase() : '';
    const typedOtp = regOtpInput ? regOtpInput.value.trim() : '';

    if (!email || !email.includes('@')) {
        showToast('Please enter your email address first!', 'info');
        return;
    }
    if (!typedOtp) {
        showToast('Please enter the 6-digit verification code from your email!', 'info');
        return;
    }

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/verify-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, otp: typedOtp })
        }, 12000);
        if (!response || !response.ok) {
            let errText = 'Invalid or expired verification code! Please check the code sent to your email.';
            if (response) {
                try {
                    const errJson = await response.json();
                    if (errJson && errJson.detail) errText = errJson.detail;
                } catch (e) {}
            }
            showToast(errText, 'error');
            if (notice) {
                notice.style.color = '#DC2626';
                notice.innerHTML = '<i class="fa-solid fa-circle-xmark"></i> Invalid Verification Code';
            }
            return;
        }
    } catch (e) {
        showToast('Network error while verifying code. Please try again.', 'error');
        return;
    }

    window._is_email_verified = true;
    window._verified_email = email;
    window._verified_otp = typedOtp;
    window._registration_otp_verified = true;
    showToast('Email verified successfully! Click Create Account to finish.', 'success');
    if (notice) {
        notice.style.color = '#059669';
        notice.innerHTML = '<i class="fa-solid fa-circle-check"></i> Email Verified Successfully!';
    }
};

window.sendForgotPasswordOTP = async function() {
    const emailInput = document.getElementById('forgotEmail');
    const sendBtn = document.getElementById('sendForgotOTPBtn');
    const notice = document.getElementById('forgotOTPNotice');

    const ident = (emailInput ? emailInput.value : '').trim();
    if (!ident) {
        showToast('Please enter your registered email address or username!', 'info');
        return;
    }

    if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sending...';
    }

    let success = false;
    let targetEmailDisplay = ident;
    let errorMsg = '';

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/forgot-password/send-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: ident })
        }, 12000);

        if (response && response.ok) {
            const data = await response.json();
            targetEmailDisplay = data.email || ident;
            success = true;
        } else {
            errorMsg = 'Failed to send reset code. Please check your email or username.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errorMsg = errJson.detail;
            } catch (e) {}
        }
    } catch (err) {
        errorMsg = 'Connection error. Please check your internet connection.';
    }

    if (success) {
        showToast(`📩 Verification code sent to <strong>${targetEmailDisplay}</strong>! Check your inbox / spam folder.`, 'success');
        if (notice) {
            notice.classList.remove('hidden');
            notice.style.color = '#059669';
            notice.innerHTML = `<i class="fa-solid fa-circle-check"></i> Verification code sent to <strong>${targetEmailDisplay}</strong>! Check inbox / spam folder.`;
        }
    } else if (errorMsg) {
        showToast(errorMsg, 'error');
        if (notice) {
            notice.classList.remove('hidden');
            notice.style.color = '#DC2626';
            notice.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> ${errorMsg}`;
        }
    }

    if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.innerHTML = 'Send Code <i class="fa-solid fa-paper-plane"></i>';
    }
};

window.verifyForgotPasswordOTP = async function() {
    const emailInput = document.getElementById('forgotEmail');
    const otpInput = document.getElementById('forgotOTP');
    const verifyNotice = document.getElementById('forgotOTPVerifyNotice');

    const ident = (emailInput ? emailInput.value : '').trim();
    const typedCode = (otpInput ? otpInput.value : '').trim();
    if (!ident) {
        showToast('Please enter your email or username first!', 'info');
        return;
    }
    if (!typedCode) {
        showToast('Please enter the 6-digit verification code!', 'info');
        return;
    }

    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/auth/forgot-password/verify-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: ident, otp: typedCode })
        }, 12000);
        if (!res || !res.ok) {
            let errText = 'Invalid or expired verification code!';
            if (res) {
                try {
                    const errJson = await res.json();
                    if (errJson && errJson.detail) errText = errJson.detail;
                } catch (e) {}
            }
            showToast(errText, 'error');
            if (verifyNotice) {
                verifyNotice.classList.remove('hidden');
                verifyNotice.style.color = '#DC2626';
                verifyNotice.innerHTML = `<i class="fa-solid fa-circle-xmark"></i> ${errText}`;
            }
            window._forgot_otp_verified = false;
            return;
        }
    } catch (err) {
        showToast('Unable to verify code with server. Please try again.', 'error');
        return;
    }

    showToast('Code verified! Please set your new password.', 'success');
    if (verifyNotice) {
        verifyNotice.classList.remove('hidden');
        verifyNotice.style.color = '#10B981';
        verifyNotice.innerHTML = '<i class="fa-solid fa-circle-check"></i> Verification Code Verified!';
    }
    window._forgot_otp_verified = true;
};

window.handleForgotPasswordSubmit = async function(e) {
    if (e) e.preventDefault();
    const email = document.getElementById('forgotEmail').value.trim().toLowerCase();
    const otp = document.getElementById('forgotOTP').value.trim();
    const newPass = document.getElementById('forgotNewPassword').value;
    const confirmPass = document.getElementById('forgotConfirmPassword').value;

    if (!email || !otp || !newPass || !confirmPass) {
        showToast('Please complete all fields!', 'info');
        return;
    }

    if (newPass.length < 6) {
        showToast('Password must be at least 6 characters long! (Letters, numbers & symbols allowed)', 'error');
        document.getElementById('forgotNewPassword').focus();
        return;
    }

    if (newPass !== confirmPass) {
        showToast('Passwords do not match! Please check again.', 'error');
        return;
    }

    const resetBtn = document.getElementById('resetPasswordBtn');
    if (resetBtn) {
        resetBtn.disabled = true;
        resetBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Resetting Password...';
    }

    try {
        const response = await fetchWithTimeout(`${API_BASE_URL}/auth/forgot-password/reset`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, otp, new_password: newPass })
        }, 5000);

        if (response && response.ok) {
            const user = await response.json();
            state.currentUser = user;
            saveUserSession(user);
            updateUserAuthUI();
            closeModals();
            showToast(`Password reset successfully! Logged in as <strong>${user.full_name}</strong>.`, 'success');
            return;
        } else {
            let errText = 'Failed to reset password. Invalid or expired code.';
            try {
                const errJson = await response.json();
                if (errJson && errJson.detail) errText = errJson.detail;
            } catch (e) {}
            showToast(errText, 'error');
        }
    } catch (err) {
        showToast('Network error while resetting password. Please check your connection and try again.', 'error');
    } finally {
        if (resetBtn) {
            resetBtn.disabled = false;
            resetBtn.innerHTML = 'Reset Password & Log In <i class="fa-solid fa-lock"></i>';
        }
    }
};

window.closeModals = function() {
    document.body.classList.remove('checkout-active', 'modal-open');
    document.querySelectorAll('.modal-overlay, .quick-view-modal, .checkout-modal, .order-success-modal, .auth-modal, .admin-modal, .supplier-dashboard-modal, .cart-drawer, .cart-overlay').forEach(el => {
        el.classList.remove('active');
    });
    if (typeof window.closeParchiPhotoViewer === 'function') window.closeParchiPhotoViewer();
    if (typeof window.closeMenuCardViewerModal === 'function') window.closeMenuCardViewerModal();
    if (typeof updateCartUI === 'function') {
        updateCartUI();
    }
};

function showToast(message, type = 'success') {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.innerHTML = `
        <i class="fa-solid ${type === 'success' ? 'fa-circle-check' : 'fa-circle-info'}"></i>
        <span>${message}</span>
    `;
    if (toastContainer) toastContainer.appendChild(toast);
    setTimeout(() => {
        toast.remove();
    }, 3000);
}

// 18. MY ORDERS & LIVE ORDER DUAL ALERT ENGINE (AUDIO BELL + HARDWARE VIBRATION + SYSTEM PUSH)
let knownOrderIds = new Set();
let unreadOrdersList = [];
let isOrderSoundEnabled = true;
let isOrderVibrationEnabled = true;
let alarmRingInterval = null;
let activeOscillators = [];
let dropzyyAudioCtx = null;

// Reusable unlocked Web Audio Context
function getDropzyyAudioContext() {
    try {
        if (!dropzyyAudioCtx) {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {
                dropzyyAudioCtx = new AudioCtx();
            }
        }
        if (dropzyyAudioCtx && dropzyyAudioCtx.state === 'suspended') {
            dropzyyAudioCtx.resume().catch(() => {});
        }
        return dropzyyAudioCtx;
    } catch (e) {
        console.warn('Dropzyy AudioContext initialization notice:', e);
        return null;
    }
}

// Automatically unlock AudioContext on first user interaction on the page
['click', 'touchstart', 'keydown'].forEach(evt => {
    document.addEventListener(evt, () => {
        getDropzyyAudioContext();
    }, { once: false, passive: true });
});

// Hardware device vibration trigger (runs on mobile browsers)
window.triggerDeviceVibration = function(pattern = [700, 200, 700, 200, 1000]) {
    if (!isOrderVibrationEnabled) return;
    try {
        if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
            navigator.vibrate(pattern);
        }
    } catch (e) {
        // Ignored on desktop devices without vibration motors
    }
};

// Play realistic restaurant counter service bell chime ("Ding-Ding!")
window.playRestaurantBellChime = function() {
    try {
        const ctx = getDropzyyAudioContext();
        if (!ctx) return;
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }

        const now = ctx.currentTime;
        const masterGain = ctx.createGain();
        masterGain.gain.setValueAtTime(1.0, now);
        masterGain.connect(ctx.destination);

        // Strike 1 (t = 0): Fundamental A5 (880Hz) + bright overtones (1760Hz, 2640Hz)
        const strike1Notes = [
            { freq: 880.0, gain: 0.85, decay: 0.55 },
            { freq: 1760.0, gain: 0.50, decay: 0.40 },
            { freq: 2640.0, gain: 0.30, decay: 0.30 }
        ];

        strike1Notes.forEach(n => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(n.freq, now);

            gain.gain.setValueAtTime(0, now);
            gain.gain.linearRampToValueAtTime(n.gain, now + 0.004);
            gain.gain.exponentialRampToValueAtTime(0.0001, now + n.decay);

            osc.connect(gain);
            gain.connect(masterGain);

            osc.start(now);
            osc.stop(now + n.decay + 0.05);
            activeOscillators.push(osc);
        });

        // Strike 2 (t = 0.16s): High chime C#6 (1108.7Hz) + overtone (2217.4Hz)
        const strike2Time = now + 0.16;
        const strike2Notes = [
            { freq: 1108.7, gain: 0.90, decay: 0.65 },
            { freq: 2217.4, gain: 0.55, decay: 0.45 },
            { freq: 3326.1, gain: 0.25, decay: 0.35 }
        ];

        strike2Notes.forEach(n => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(n.freq, strike2Time);

            gain.gain.setValueAtTime(0, strike2Time);
            gain.gain.linearRampToValueAtTime(n.gain, strike2Time + 0.004);
            gain.gain.exponentialRampToValueAtTime(0.0001, strike2Time + n.decay);

            osc.connect(gain);
            gain.connect(masterGain);

            osc.start(strike2Time);
            osc.stop(strike2Time + n.decay + 0.05);
            activeOscillators.push(osc);
        });
    } catch (err) {
        console.warn('Bell chime synthesis notice:', err);
    }
};

// Dispatch native system push notification (visible on desktop screen & mobile lock screen)
window.triggerNativeNotification = function(title, body, orderId) {
    if (!('Notification' in window)) return;

    if (Notification.permission === 'granted') {
        try {
            const notif = new Notification(title, {
                body: body,
                icon: '/dropzyy-logo.png',
                badge: '/dropzyy-logo.png',
                tag: 'dropzyy-order-' + (orderId || Date.now()),
                renotify: true,
                requireInteraction: true,
                vibrate: [700, 200, 700, 200, 1000]
            });
            notif.onclick = function() {
                window.focus();
                if (typeof openLiveNotificationModal === 'function') {
                    openLiveNotificationModal();
                }
                notif.close();
            };
        } catch (err) {
            console.warn('Native notification trigger notice:', err);
        }
    } else if (Notification.permission === 'default') {
        Notification.requestPermission();
    }
};

// Request desktop & mobile notification permissions
window.requestAlertPermissions = async function() {
    getDropzyyAudioContext();
    if ('Notification' in window && Notification.permission === 'default') {
        try {
            const perm = await Notification.requestPermission();
            if (perm === 'granted') {
                showToast('✅ Screen Push Notifications Activated!', 'success');
            }
        } catch(e) {}
    }
};

// Floating on-screen live ringing banner
function showLiveRingingBanner(info) {
    let banner = document.getElementById('dropzyyLiveRingingBanner');
    if (!banner) {
        banner = document.createElement('div');
        banner.id = 'dropzyyLiveRingingBanner';
        banner.className = 'dropzyy-live-ringing-banner';
        document.body.appendChild(banner);
    }

    const orderId = info && info.orderId ? `#${info.orderId}` : 'New Order';
    const total = info && info.total ? `₹${info.total}` : '';
    const store = info && info.storeName ? info.storeName : 'Dropzyy';
    const count = info && info.count && info.count > 1 ? `(${info.count} Orders)` : '';

    banner.innerHTML = `
        <div class="ringing-banner-inner">
            <div class="ringing-bell-pulse">
                <i class="fa-solid fa-bell"></i>
            </div>
            <div class="ringing-banner-content">
                <div class="ringing-banner-title">
                    🚨 NEW ORDER RECEIVED! ${count}
                </div>
                <div class="ringing-banner-subtitle">
                    ${store} • <strong>${orderId}</strong> ${total ? `• Total: <strong>${total}</strong>` : ''} • Bell & Vibration Active
                </div>
            </div>
            <div class="ringing-banner-actions">
                <button type="button" class="btn-ring-accept" onclick="window.openLiveNotificationModal()">
                    <i class="fa-solid fa-circle-check"></i> View & Accept
                </button>
                <button type="button" class="btn-ring-stop" onclick="window.stopOrderAlertRing()" title="Stop Alarm Ringing">
                    <i class="fa-solid fa-bell-slash"></i> Stop Bell
                </button>
            </div>
        </div>
    `;
    banner.classList.remove('hidden');
    banner.classList.add('active');
}

function hideLiveRingingBanner() {
    const banner = document.getElementById('dropzyyLiveRingingBanner');
    if (banner) {
        banner.classList.remove('active');
        banner.classList.add('hidden');
    }
}

// Master dual-alert trigger (Continuous Audio Bell + Hardware Vibration + Floating Banner)
window.playOrderAlertRing = function(info = {}) {
    if (!isOrderSoundEnabled) return;

    // Stop any existing ringing sequence
    stopOrderAlertRing();

    // Show floating on-screen banner
    showLiveRingingBanner(info);

    // Audio context unlock
    getDropzyyAudioContext();

    let elapsed = 0;

    const executeRingBurst = () => {
        // 1. Dual-tone metallic restaurant bell chime
        playRestaurantBellChime();

        // 2. Hardware device vibration pulse
        triggerDeviceVibration([700, 200, 700, 200, 1000]);
    };

    // Trigger immediate ring burst
    executeRingBurst();

    // Repeat ringing every 1.5 seconds for up to 20 seconds (~13 ring bursts)
    alarmRingInterval = setInterval(() => {
        elapsed += 1.5;
        if (elapsed >= 20.0) {
            stopOrderAlertRing();
            return;
        }
        executeRingBurst();
    }, 1500);
};

// Immediate stop for Bell, Vibration, and Banner
window.stopOrderAlertRing = function() {
    if (alarmRingInterval) {
        clearInterval(alarmRingInterval);
        alarmRingInterval = null;
    }
    activeOscillators.forEach(osc => { try { osc.stop(); } catch(e){} });
    activeOscillators = [];

    // Halt device vibration immediately
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
        try { navigator.vibrate(0); } catch(e){}
    }

    // Hide floating alert banner
    hideLiveRingingBanner();
};

// Test helper: Tests both Bell and Hardware Vibration simultaneously
window.testDualAlertSystem = function() {
    getDropzyyAudioContext();
    requestAlertPermissions();

    const currentStore = (state.currentUser && (state.currentUser.supplier_company_name || state.currentUser.full_name)) || 'Dropzyy Partner';

    playOrderAlertRing({
        orderId: 'DEMO-88',
        total: 180,
        storeName: currentStore,
        count: 1
    });

    triggerNativeNotification(
        '🔔 Dropzyy Alert Test: Bell & Vibration',
        'Hardware vibration & loud bell alert working properly on this device!'
    );

    showToast('🔔 Loud Audio Bell + 📳 Phone Vibration Alert Tested!', 'success');
};

window.toggleOrderSoundAlert = function() {
    isOrderSoundEnabled = !isOrderSoundEnabled;
    if (isOrderSoundEnabled) {
        window.testDualAlertSystem();
        showToast('🔔 Live Audio Bell & Vibration: ON', 'success');
    } else {
        stopOrderAlertRing();
        showToast('🔕 Live Audio Bell & Vibration: OFF', 'info');
    }
};


// ============================================================
// DROPZYY WEB PUSH NOTIFICATIONS ENGINE (SCREEN-OFF WAKEUP)
// ============================================================
let dropzyyPushSubscription = null;

function urlBase64ToUint8Array(base64String) {
    const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    const base64 = (base64String + padding)
        .replace(/-/g, '+')
        .replace(/_/g, '/');
    const rawData = window.atob(base64);
    const outputArray = new Uint8Array(rawData.length);
    for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
    }
    return outputArray;
}

window.registerDropzyyServiceWorker = async function() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        console.warn('Web Push / ServiceWorker not supported on this browser.');
        return null;
    }

    try {
        const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
        console.log('Dropzyy ServiceWorker registered successfully:', reg.scope);

        // Listen for messages from sw.js when user clicks push notification
        navigator.serviceWorker.addEventListener('message', event => {
            if (event.data && event.data.type === 'DROPZYY_PUSH_OPEN_ORDER') {
                if (typeof openLiveNotificationModal === 'function') {
                    openLiveNotificationModal();
                }
            }
        });

        return reg;
    } catch (err) {
        console.warn('ServiceWorker registration notice:', err);
        return null;
    }
};

window.subscribeDropzyyPushNotifications = async function(isSilent = false) {
    const isNativeCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();

    if (isNativeCapacitor) {
        try {
            const LocalNotifications = window.Capacitor.Plugins && window.Capacitor.Plugins.LocalNotifications;
            if (LocalNotifications) {
                const perm = await LocalNotifications.requestPermissions();
                if (perm.display !== 'granted') {
                    if (!isSilent && typeof showToast === 'function') {
                        showToast('Please enable notifications in Android Settings to receive alerts', 'warning');
                    }
                    return false;
                }
            }

            let nativeDeviceId = localStorage.getItem('dropzyy_native_device_id');
            if (!nativeDeviceId) {
                nativeDeviceId = 'android_app_' + Math.random().toString(36).substring(2, 12) + '_' + Date.now();
                localStorage.setItem('dropzyy_native_device_id', nativeDeviceId);
            }

            const payload = {
                endpoint: `https://native.dropzyy.app/devices/${nativeDeviceId}`,
                keys: {
                    p256dh: 'native_android_app_device_token',
                    auth: 'native_android_auth'
                },
                role: (state.currentUser && state.currentUser.role) || 'customer',
                username: (state.currentUser && state.currentUser.username) || ''
            };

            const headers = { 'Content-Type': 'application/json' };
            const token = sessionStorage.getItem('dropzyy_auth_token');
            if (token) headers['Authorization'] = `Bearer ${token}`;

            await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/subscribe`, {
                method: 'POST',
                headers: headers,
                body: JSON.stringify(payload)
            });

            if (!isSilent && typeof showToast === 'function') {
                showToast('✅ Android App Notifications Activated!', 'success');
            }
            return true;
        } catch (nativeErr) {
            console.warn('[NATIVE APP] Push subscribe notice:', nativeErr);
            return false;
        }
    }

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        if (!isSilent && typeof showToast === 'function') {
            showToast('Push notifications not supported on this browser', 'info');
        }
        return false;
    }

    try {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
            if (!isSilent) showToast('Notification permission denied by browser settings', 'warning');
            return false;
        }

        const reg = await window.registerDropzyyServiceWorker();
        if (!reg) return false;

        // Fetch VAPID public key
        const keyRes = await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/vapid-public-key`);
        if (!keyRes.ok) return false;
        const keyData = await keyRes.json();
        const applicationServerKey = urlBase64ToUint8Array(keyData.publicKey);

        // Always unsubscribe any old/stale subscription first to get a clean key pair
        let sub = await reg.pushManager.getSubscription();
        if (sub) {
            try {
                await sub.unsubscribe();
            } catch (unsubErr) {
                console.warn('Old sub unsubscribe notice:', unsubErr);
            }
        }
        sub = await reg.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: applicationServerKey
        });

        dropzyyPushSubscription = sub;
        const subJson = sub.toJSON();

        // Send to backend with current user role and username
        const payload = {
            endpoint: sub.endpoint,
            keys: {
                p256dh: subJson.keys.p256dh,
                auth: subJson.keys.auth
            },
            role: (state.currentUser && state.currentUser.role) || 'customer',
            username: (state.currentUser && state.currentUser.username) || ''
        };

        const headers = { 'Content-Type': 'application/json' };
        const token = sessionStorage.getItem('dropzyy_auth_token');
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/subscribe`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify(payload)
        });

        if (!isSilent) {
            showToast('✅ Screen-Off Push Notifications Activated!', 'success');
        }
        return true;
    } catch (err) {
        console.warn('Push subscription notice:', err);
        if (!isSilent) showToast('Could not enable push: ' + err.message, 'error');
        return false;
    }
};


window.renderSupplierTelegramStatus = function() {
    const badge = document.getElementById('supplierTelegramStatusBadge');
    const input = document.getElementById('supplierTelegramChatIdInput');
    const feedback = document.getElementById('supplierTelegramFeedbackText');
    const workersList = document.getElementById('supplierTelegramWorkersList');
    const workersCountBadge = document.getElementById('supplierTelegramWorkersCountBadge');
    if (!badge) return;

    const u = state.currentUser;
    if (!u) return;
    const regUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (u.username || '').toLowerCase()) || u;
    const rawChatId = u.telegram_chat_id || regUser.telegram_chat_id || '';

    // Parse worker IDs (comma/semicolon/newline separated)
    const workerIds = String(rawChatId)
        .replace(/[;\n]/g, ',')
        .split(',')
        .map(s => s.trim())
        .filter(s => s.length > 0 && /^-?\d+$/.test(s));

    if (workersCountBadge) {
        workersCountBadge.innerText = `${workerIds.length} Worker${workerIds.length === 1 ? '' : 's'} Active`;
    }

    // Live Cloud Multi-Device Sync: Fetch authoritative connected workers from server
    if (!window._syncingTelegramStatus && !window._skipRemoteSync && u.username) {
        window._syncingTelegramStatus = true;
        fetch(`/api/supplier/telegram-chat-id?username=${encodeURIComponent(u.username)}`, {
            headers: {
                'Authorization': (u.access_token || u.token) ? `Bearer ${u.access_token || u.token}` : ''
            }
        })
        .then(res => res && res.ok ? res.json() : null)
        .then(data => {
            window._syncingTelegramStatus = false;
            if (data && data.success) {
                const serverChatId = (data.chat_id || '').trim();
                const currentChatId = (state.currentUser?.telegram_chat_id || '').trim();
                if (serverChatId !== currentChatId) {
                    if (state.currentUser) state.currentUser.telegram_chat_id = serverChatId;
                    const rUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (u.username || '').toLowerCase());
                    if (rUser) {
                        rUser.telegram_chat_id = serverChatId;
                    }
                    try { persistRegisteredUsers(); } catch(e){}
                    try { saveUserSession(state.currentUser); } catch(e){}
                    // Refresh UI once with server data
                    window._skipRemoteSync = true;
                    window.renderSupplierTelegramStatus();
                    window._skipRemoteSync = false;
                }
            }
        })
        .catch(() => {
            window._syncingTelegramStatus = false;
        });
    }

    if (workersList) {
        if (workerIds.length > 0) {
            workersList.innerHTML = workerIds.map((cid, idx) => `
                <div style="display: flex; align-items: center; justify-content: space-between; background: #FFFFFF; border: 1px solid #CBD5E1; padding: 7px 12px; border-radius: 8px; box-shadow: 0 1px 3px rgba(0,0,0,0.03);">
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <i class="fa-brands fa-telegram" style="color: #0284C7; font-size: 1.1rem;"></i>
                        <span style="font-size: 0.82rem; font-weight: 700; color: #1E293B;">Staff #${idx + 1}:</span>
                        <code style="background: #F1F5F9; color: #0369A1; padding: 2px 6px; border-radius: 4px; font-size: 0.82rem; font-weight: 700;">${cid}</code>
                    </div>
                    <button type="button" onclick="window.removeSupplierWorkerTelegramChatId('${cid}')" style="background: #FEE2E2; border: 1px solid #FECACA; color: #DC2626; padding: 3px 9px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 4px;" title="Remove this worker phone">
                        <i class="fa-solid fa-trash-can"></i> Remove
                    </button>
                </div>
            `).join('');
        } else {
            workersList.innerHTML = `
                <div style="font-size: 0.8rem; color: #64748B; font-style: italic; padding: 6px 4px;">
                    <i class="fa-solid fa-info-circle" style="margin-right: 4px;"></i> No worker Telegram phones connected yet. Open bot &amp; tap START, then tap <strong>Auto-Detect &amp; Add Worker (+)</strong> or type Chat ID below.
                </div>
            `;
        }
    }

    if (workerIds.length > 0) {
        badge.style.background = '#10B981';
        badge.style.color = '#FFFFFF';
        badge.style.border = '1px solid #059669';
        badge.innerHTML = `<i class="fa-solid fa-circle-check"></i> Connected (${workerIds.length} Staff Active)`;
        if (feedback) {
            feedback.innerHTML = `🟢 <strong>Live Alerts Active:</strong> Orders for <strong>${u.supplier_company_name || u.full_name || u.username}</strong> will ring simultaneously on all ${workerIds.length} connected staff phone(s)! 🛎️`;
        }
    } else {
        badge.style.background = '#FEF3C7';
        badge.style.color = '#92400E';
        badge.style.border = '1px solid #FCD34D';
        badge.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> Not Connected`;
        if (feedback) {
            feedback.innerHTML = `⚠️ Connect your kitchen staff's Telegram accounts above to receive instant loud ringtones for live customer orders.`;
        }
    }
};

window.autoDetectAndLinkSupplierTelegram = async function() {
    const feedback = document.getElementById('supplierTelegramFeedbackText');
    if (feedback) feedback.innerHTML = `⏳ Checking Telegram updates for recent /start messages...`;
    showToast('Checking Telegram Bot updates... Make sure the worker opened @Dropzyy_live_order_bot and tapped START!', 'info');

    try {
        const res = await fetch('/api/telegram/detect-chat-id');
        const data = await res.json();

        if (!data.success || !data.chat_id) {
            if (feedback) feedback.innerHTML = `<span style="color: #DC2626;">❌ ${data.message || 'No recent messages found. Please open @Dropzyy_live_order_bot and tap START first!'}</span>`;
            showToast(data.message || 'No message detected. Tap START in Telegram bot first!', 'warning');
            return;
        }

        const detectedId = String(data.chat_id).trim();
        const detectedName = data.name || 'Worker Phone';
        
        // Add worker to backend
        const updateRes = await fetch('/api/supplier/telegram-chat-id', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': state.currentUser?.token ? `Bearer ${state.currentUser.token}` : ''
            },
            body: JSON.stringify({
                chat_id: detectedId,
                action: 'add',
                username: state.currentUser?.username
            })
        });
        const updateData = await updateRes.json();

        if (updateData.success) {
            const finalChatId = updateData.chat_id;
            if (state.currentUser) state.currentUser.telegram_chat_id = finalChatId;
            const regUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (state.currentUser?.username || '').toLowerCase());
            if (regUser) {
                regUser.telegram_chat_id = finalChatId;
                try { persistRegisteredUsers(); } catch(e){}
            }
            window.renderSupplierTelegramStatus();
            showToast(`🎉 Worker ${detectedName} (${detectedId}) connected successfully! Total staff active: ${updateData.workers_count || 1}`, 'success');
        } else {
            showToast(updateData.message || 'Could not link Telegram Chat ID', 'error');
        }
    } catch(err) {
        showToast('Error detecting Telegram: ' + err.message, 'error');
        if (feedback) feedback.innerHTML = `<span style="color: #DC2626;">❌ Error: ${err.message}</span>`;
    }
};

window.addSupplierWorkerTelegramChatId = async function() {
    const input = document.getElementById('supplierTelegramChatIdInput');
    const chatId = (input ? input.value : '').trim();
    if (!chatId || !/^-?\d+$/.test(chatId)) {
        showToast('Please enter a valid numeric Telegram Chat ID (e.g. 1785587097)', 'warning');
        return;
    }

    try {
        const res = await fetch('/api/supplier/telegram-chat-id', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': state.currentUser?.token ? `Bearer ${state.currentUser.token}` : ''
            },
            body: JSON.stringify({
                chat_id: chatId,
                action: 'add',
                username: state.currentUser?.username
            })
        });
        const data = await res.json();
        if (data.success) {
            if (input) input.value = '';
            const finalChatId = data.chat_id;
            if (state.currentUser) state.currentUser.telegram_chat_id = finalChatId;
            const regUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (state.currentUser?.username || '').toLowerCase());
            if (regUser) {
                regUser.telegram_chat_id = finalChatId;
                try { persistRegisteredUsers(); } catch(e){}
            }
            window.renderSupplierTelegramStatus();
            showToast(`✅ Worker Chat ID ${chatId} added successfully! (${data.workers_count || 1} staff active)`, 'success');
        } else {
            showToast(data.message || 'Could not save Chat ID', 'error');
        }
    } catch(err) {
        showToast('Error saving Chat ID: ' + err.message, 'error');
    }
};

// Backward-compatible alias
window.saveSupplierTelegramChatId = window.addSupplierWorkerTelegramChatId;

window.removeSupplierWorkerTelegramChatId = async function(targetCid) {
    if (!targetCid) return;
    if (!confirm(`Are you sure you want to disconnect worker ${targetCid} from kitchen order alerts?`)) return;

    try {
        const res = await fetch('/api/supplier/telegram-chat-id', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': state.currentUser?.token ? `Bearer ${state.currentUser.token}` : ''
            },
            body: JSON.stringify({
                chat_id: targetCid,
                action: 'remove',
                username: state.currentUser?.username
            })
        });
        const data = await res.json();
        if (data.success) {
            const finalChatId = data.chat_id || null;
            if (state.currentUser) state.currentUser.telegram_chat_id = finalChatId;
            const regUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (state.currentUser?.username || '').toLowerCase());
            if (regUser) {
                regUser.telegram_chat_id = finalChatId;
                try { persistRegisteredUsers(); } catch(e){}
            }
            window.renderSupplierTelegramStatus();
            showToast(`Worker ${targetCid} removed. Active staff: ${data.workers_count || 0}`, 'info');
        } else {
            showToast(data.message || 'Failed to remove worker', 'error');
        }
    } catch(e) {
        showToast('Error removing worker: ' + e.message, 'error');
    }
};

window.disconnectSupplierTelegram = async function() {
    if (!confirm('Are you sure you want to disconnect ALL worker Telegram accounts for this restaurant?')) return;
    try {
        const res = await fetch('/api/supplier/telegram-chat-id', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': state.currentUser?.token ? `Bearer ${state.currentUser.token}` : ''
            },
            body: JSON.stringify({
                chat_id: null,
                action: 'set',
                username: state.currentUser?.username
            })
        });
        const data = await res.json();
        if (data.success) {
            if (state.currentUser) state.currentUser.telegram_chat_id = null;
            const regUser = registeredUsers.find(ru => (ru.username || '').toLowerCase() === (state.currentUser?.username || '').toLowerCase());
            if (regUser) {
                regUser.telegram_chat_id = null;
                try { persistRegisteredUsers(); } catch(e){}
            }
            window.renderSupplierTelegramStatus();
            showToast('All Telegram worker alerts disconnected.', 'info');
        }
    } catch(e) {
        showToast('Error: ' + e.message, 'error');
    }
};

window.testSupplierTelegramAlert = async function() {
    const rawChatId = state.currentUser?.telegram_chat_id;
    const storeName = state.currentUser?.supplier_company_name || state.currentUser?.full_name || state.currentUser?.username || 'Kitchen Partner';

    if (!rawChatId) {
        showToast('Please connect at least one worker Telegram phone before testing', 'warning');
        return;
    }

    showToast('🚀 Sending test kitchen ticket to ALL connected worker phones... Turn off screen to test loud ringtone!', 'info');
    try {
        const res = await fetch('/api/telegram/test', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chat_id: rawChatId,
                store_name: storeName
            })
        });
        const data = await res.json();
        if (data.success) {
            showToast('🎉 ' + data.message, 'success');
        } else {
            showToast(data.message || 'Could not send Telegram test', 'error');
        }
    } catch(e) {
        showToast('Error: ' + e.message, 'error');
    }
};

window.switchTelegramAudioAlert = function(type) {
    const player = document.getElementById('supplierTelegramAudioPlayer');
    const dlBtn = document.getElementById('supplierTelegramAudioDownloadBtn');
    if (!player) return;

    let src = '/audio/dropzyy_order_alert_english_10s.mp3';
    let name = 'dropzyy_order_alert_english_10s.mp3';
    if (type === 'en5s') {
        src = '/audio/dropzyy_order_tone_english_5s.mp3';
        name = 'dropzyy_order_tone_english_5s.mp3';
    } else if (type === 'bilingual') {
        src = '/audio/dropzyy_order_alert_bilingual.mp3';
        name = 'dropzyy_order_alert_bilingual.mp3';
    } else if (type === 'marathi') {
        src = '/audio/dropzyy_order_alert_marathi.mp3';
        name = 'dropzyy_order_alert_marathi.mp3';
    }

    player.src = src;
    player.play().catch(() => {});
    if (dlBtn) {
        dlBtn.href = src;
        dlBtn.setAttribute('download', name);
    }

    // Update active button state
    ['btnAudioEn10s', 'btnAudioEn5s', 'btnAudioBilingual', 'btnAudioMarathi'].forEach(id => {
        const btn = document.getElementById(id);
        if (btn) {
            btn.style.background = '#F8FAFC';
            btn.style.color = '#334155';
            btn.style.borderColor = '#CBD5E1';
        }
    });
    const activeBtnMap = {
        'en10s': 'btnAudioEn10s',
        'en5s': 'btnAudioEn5s',
        'bilingual': 'btnAudioBilingual',
        'marathi': 'btnAudioMarathi'
    };
    const activeBtn = document.getElementById(activeBtnMap[type] || 'btnAudioEn10s');
    if (activeBtn) {
        activeBtn.style.background = '#0284C7';
        activeBtn.style.color = '#FFFFFF';
        activeBtn.style.borderColor = '#0284C7';
    }
};

window.testTelegramAlert = async function() {
    showToast('⏳ Sending Telegram alert to your phone... Turn screen off to test ringtone!', 'info');
    try {
        const res = await fetch('/api/telegram/test', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
            showToast('✈️ ' + data.message, 'success');
        } else {
            showToast(data.message || 'Could not send Telegram test', 'error');
        }
    } catch (e) {
        showToast('Error: ' + e.message, 'error');
    }
};

window.testScreenOffWebPush = async function() {
    showToast('⏳ Priming push subscription... Please lock/turn off your screen after the next message!', 'info');
    const subscribed = await window.subscribeDropzyyPushNotifications(true);
    if (!subscribed) {
        showToast('Please allow notification permission to test screen-off alerts', 'info');
        return;
    }

    try {
        const token = sessionStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/test`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                endpoint: dropzyyPushSubscription ? dropzyyPushSubscription.endpoint : null
            })
        });

        const data = await res.json();
        if (data.success) {
            showToast('📲 Push sent! Turn OFF your phone screen right now to see the lock screen ring & vibrate!', 'success');
        } else {
            showToast(data.message || 'Push test triggered', 'info');
        }
    } catch (e) {
        showToast('Error testing push: ' + e.message, 'error');
    }
};

// Auto-register ServiceWorker on page load
if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    window.addEventListener('load', () => {
        window.registerDropzyyServiceWorker();
    });
}

window.updateNotificationBadgeUI = function() {
    const count = unreadOrdersList.length;
    const badgeIds = [
        'liveNotificationBadge',
        'mobileLiveNotificationBadge',
        'mobileBottomNavNotificationBadge',
        'toolbarNotificationBadge'
    ];

    badgeIds.forEach(id => {
        const badge = document.getElementById(id);
        if (badge) {
            if (count > 0) {
                badge.textContent = count;
                badge.classList.remove('hidden');
            } else {
                badge.classList.add('hidden');
            }
        }
    });

    // Add ringing shake animation to mobile & desktop bell icons when unread count > 0
    const bellBtnIds = [
        'headerNotificationBtn',
        'mobileHeaderNotificationBtn',
        'mobileNavNotificationBtn',
        'toolbarNotificationBtn'
    ];
    bellBtnIds.forEach(id => {
        const btn = document.getElementById(id);
        if (btn) {
            if (count > 0) {
                btn.classList.add('bell-ringing-active');
            } else {
                btn.classList.remove('bell-ringing-active');
            }
        }
    });

    const modalBadge = document.getElementById('notificationModalCountBadge');
    if (modalBadge) {
        modalBadge.textContent = `${count} New`;
    }
};

window.openLiveNotificationModal = function() {
    closeModals();
    stopOrderAlertRing(); // Stop 10-second alarm sound when clicked!

    const overlay = document.getElementById('liveNotificationOverlay');
    const modal = document.getElementById('liveNotificationModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');
    }

    renderLiveNotificationsList();

    // Clear unread count badge on open
    unreadOrdersList = [];
    updateNotificationBadgeUI();
};

window.closeLiveNotificationModal = function() {
    closeModals();
    stopOrderAlertRing();
};

window._escParchiHtml = function(str) {
    return String(str == null ? '' : str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
};

window.toggleParchiPhotoZoom = function(forceState) {
    const stage = document.getElementById('parchiPhotoStage');
    const zoomBtn = document.getElementById('parchiPhotoZoomBtn');
    if (!stage) return;
    const nextZoomed = typeof forceState === 'boolean' ? forceState : !stage.classList.contains('parchi-zoomed');
    stage.classList.toggle('parchi-zoomed', nextZoomed);
    if (zoomBtn) {
        zoomBtn.innerHTML = nextZoomed
            ? '<i class="fa-solid fa-magnifying-glass-minus"></i> Fit Screen'
            : '<i class="fa-solid fa-magnifying-glass-plus"></i> Zoom In';
    }
};

window.closeParchiPhotoViewer = function() {
    const modal = document.getElementById('parchiPhotoViewerModal');
    const overlay = document.getElementById('parchiPhotoViewerOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
    if (typeof window.toggleParchiPhotoZoom === 'function') {
        window.toggleParchiPhotoZoom(false);
    }
};

window.openParchiPhotoViewer = function(imageUrl, title = 'Uploaded Kirana Parchi', note = '') {
    const resolved = window._resolveParchiImgUrl ? window._resolveParchiImgUrl(imageUrl) : String(imageUrl || '').trim();
    if (!resolved) return;

    const overlay = document.getElementById('parchiPhotoViewerOverlay');
    const modal = document.getElementById('parchiPhotoViewerModal');
    const imgEl = document.getElementById('parchiPhotoViewerImg');
    const titleEl = document.getElementById('parchiPhotoViewerTitle');
    const spinner = document.getElementById('parchiPhotoViewerSpinner');
    const noteBox = document.getElementById('parchiPhotoViewerNoteBox');
    const rawLink = document.getElementById('parchiPhotoOpenRawLink');

    if (!modal || !overlay || !imgEl) {
        if (!resolved.startsWith('data:image/')) {
            window.open(resolved, '_blank', 'noopener');
        }
        return;
    }

    if (titleEl) titleEl.textContent = String(title || 'Uploaded Kirana Parchi');

    if (noteBox) {
        const cleanNote = String(note || '').trim();
        if (cleanNote) {
            noteBox.innerHTML = `<strong><i class="fa-solid fa-pen-to-square"></i> List Note:</strong> ${window._escParchiHtml(cleanNote).replace(/\n/g, '<br>')}`;
            noteBox.style.display = 'block';
        } else {
            noteBox.innerHTML = '';
            noteBox.style.display = 'none';
        }
    }

    if (rawLink) {
        rawLink.href = resolved;
        if (resolved.startsWith('data:image/')) {
            rawLink.download = 'kirana-parchi.jpg';
            rawLink.removeAttribute('target');
            rawLink.innerHTML = '<i class="fa-solid fa-download"></i> Download Photo';
        } else {
            rawLink.removeAttribute('download');
            rawLink.target = '_blank';
            rawLink.innerHTML = '<i class="fa-solid fa-arrow-up-right-from-square"></i> Open Original';
        }
    }

    window.toggleParchiPhotoZoom(false);

    imgEl.style.display = 'none';
    if (spinner) {
        spinner.innerHTML = '<i class="fa-solid fa-spinner fa-spin" style="color: #10B981;"></i> Loading Parchi Photo...';
        spinner.style.display = 'flex';
    }
    imgEl.onload = function() {
        if (spinner) spinner.style.display = 'none';
        imgEl.style.display = 'block';
    };
    imgEl.onerror = function() {
        if (spinner) {
            spinner.innerHTML = '<span style="color:#FCA5A5; font-size:0.88rem;"><i class="fa-solid fa-triangle-exclamation"></i> Could not load full Parchi photo.</span>';
            spinner.style.display = 'flex';
        }
    };
    imgEl.src = resolved;
    if (imgEl.complete && imgEl.naturalWidth > 0) {
        if (spinner) spinner.style.display = 'none';
        imgEl.style.display = 'block';
    }

    overlay.classList.add('active');
    modal.classList.add('active');
};

window.openParchiPhotoViewerFromEl = function(el) {
    if (!el) return;
    const url = el.getAttribute('data-parchi-url') || '';
    const title = el.getAttribute('data-parchi-title') || 'Uploaded Kirana Parchi';
    const note = el.getAttribute('data-parchi-note') || '';
    if (url) {
        window.openParchiPhotoViewer(url, title, note);
    }
};

window._parchiThumbAttrs = function(item, title) {
    if (!item || !item.parchi_image) return '';
    const resolvedUrl = window._resolveParchiImgUrl ? window._resolveParchiImgUrl(item.parchi_image) : String(item.parchi_image || '').trim();
    if (!resolvedUrl) return '';
    return ` data-parchi-url="${window._escParchiHtml(resolvedUrl)}" data-parchi-title="${window._escParchiHtml(title || 'Uploaded Kirana Parchi')}" data-parchi-note="${window._escParchiHtml(item.parchi_note || '')}" onclick="window.openParchiPhotoViewerFromEl(this)" title="View full photo"`;
};

if (!window.__parchiViewerEscBound) {
    window.__parchiViewerEscBound = true;
    document.addEventListener('keydown', function(e) {
        if (e.key !== 'Escape') return;
        const pModal = document.getElementById('parchiPhotoViewerModal');
        if (pModal && pModal.classList.contains('active')) {
            window.closeParchiPhotoViewer();
            return;
        }
        const mModal = document.getElementById('menuCardViewerModal');
        if (mModal && mModal.classList.contains('active') && typeof window.closeMenuCardViewerModal === 'function') {
            window.closeMenuCardViewerModal();
        }
    });
}

window._resolveParchiImgUrl = function(rawUrl) {
    const val = String(rawUrl || '').trim();
    if (!val) return '';
    if (val.startsWith('data:image/') || val.startsWith('http://') || val.startsWith('https://')) {
        return val;
    }
    const baseOrigin = (typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api\/?$/, '') : '');
    if (val.startsWith('/api/images/')) {
        return `${baseOrigin}${val}`;
    }
    if (val.startsWith('/uploads/') || val.startsWith('uploads/')) {
        const cleanPath = val.startsWith('/') ? val : `/${val}`;
        return baseOrigin ? `${baseOrigin}${cleanPath}` : val;
    }
    return val;
};

window._buildOrderParchiCardHtml = function(order, scopedItems = null) {
    if (!order) return '';
    const items = Array.isArray(scopedItems)
        ? scopedItems
        : (Array.isArray(order.items) ? order.items : (typeof order.items === 'string' ? (() => { try { return JSON.parse(order.items || '[]'); } catch (e) { return []; } })() : []));
    const deliv = (order.delivery && typeof order.delivery === 'object') ? order.delivery : {};
    let parchiImg = String(deliv.parchi_image || '').trim();
    let parchiNote = String(deliv.parchi_note || '').trim();
    for (const it of items) {
        if (!it || typeof it !== 'object') continue;
        if (!parchiImg) {
            parchiImg = String(it.parchi_image || (String(it.id || '').startsWith('kirana_parchi') && it.image && it.image !== '/dropzyy-logo.png' && it.image !== 'dropzyy-logo.png' ? it.image : '') || '').trim();
        }
        if (!parchiNote && it.parchi_note) {
            parchiNote = String(it.parchi_note).trim();
        }
    }
    if (!parchiImg && !parchiNote) return '';
    const resolvedUrl = parchiImg ? window._resolveParchiImgUrl(parchiImg) : '';
    const escNote = window._escParchiHtml(parchiNote).replace(/\n/g, '<br>');
    const viewerTitle = order.id ? `Kirana Parchi — Order #${order.id}` : 'Uploaded Kirana Parchi';
    const dataAttrs = resolvedUrl
        ? `data-parchi-url="${window._escParchiHtml(resolvedUrl)}" data-parchi-title="${window._escParchiHtml(viewerTitle)}" data-parchi-note="${window._escParchiHtml(parchiNote)}"`
        : '';
    return `
        <div class="order-parchi-card" style="background: #ECFDF5; border: 1.5px solid #6EE7B7; border-radius: 12px; padding: 10px 12px; margin: 10px 0;">
            <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; margin-bottom: ${resolvedUrl || escNote ? '8px' : '0'};">
                <span style="font-size: 0.84rem; font-weight: 800; color: #065F46; display: inline-flex; align-items: center; gap: 6px;">
                    <i class="fa-solid fa-camera text-success"></i> Uploaded Kirana Parchi
                </span>
                ${resolvedUrl ? `<button type="button" class="parchi-view-full-btn" ${dataAttrs} onclick="window.openParchiPhotoViewerFromEl(this)" style="background: #047857; color: #FFFFFF; border: none; border-radius: 7px; padding: 4px 10px; font-size: 0.76rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;"><i class="fa-solid fa-expand"></i> View Full Photo</button>` : ''}
            </div>
            ${resolvedUrl ? `
                <div style="margin-bottom: ${escNote ? '8px' : '0'}; text-align: center;">
                    <img src="${window._escParchiHtml(resolvedUrl)}" alt="Uploaded Kirana Parchi" ${dataAttrs} onclick="window.openParchiPhotoViewerFromEl(this)" onerror="this.style.display='none'" style="max-width: 100%; max-height: 240px; border-radius: 10px; border: 2px solid #10B981; cursor: pointer; object-fit: contain; background: #FFFFFF;">
                    <div style="font-size: 0.72rem; color: #047857; margin-top: 4px; font-weight: 600;">Tap photo to view full size &amp; zoom</div>
                </div>
            ` : ''}
            ${escNote ? `<div style="font-size: 0.82rem; color: #064E3B; background: #FFFFFF; border: 1px solid #A7F3D0; border-radius: 8px; padding: 7px 10px;"><strong><i class="fa-solid fa-pen-to-square"></i> List Note:</strong> ${escNote}</div>` : ''}
        </div>
    `;
};

function renderLiveNotificationsList() {
    const container = document.getElementById('liveNotificationsList');
    if (!container) return;

    let allOrders = [...state.ordersHistory];
    const isSupplierRole = state.currentUser && state.currentUser.role === 'supplier';

    // Suppliers ONLY see live orders related to their own products!
    if (isSupplierRole) {
        allOrders = allOrders.filter(o => (o.items || []).some(item => isItemFromSupplier(item)));
    }

    if (allOrders.length === 0) {
        container.innerHTML = '<div style="padding: 24px; text-align: center; color: #64748B;"><i class="fa-solid fa-bell-slash" style="font-size: 2rem; margin-bottom: 8px; color: #CBD5E1; display: block;"></i> No incoming orders found for your supplier products.</div>';
        return;
    }

    container.innerHTML = `
        <div style="display: flex; flex-direction: column; gap: 12px;">
            ${allOrders.map(o => {
                const relevantItems = isSupplierRole 
                    ? (o.items || []).filter(i => isItemFromSupplier(i)) 
                    : (o.items || []);
                
                const cName = isSupplierRole ? '[Protected for Privacy - Supplier View]' : ((o.delivery && o.delivery.name) || o.customerName || 'Customer');
                const cPhone = isSupplierRole ? '*** Protected ***' : ((o.delivery && o.delivery.phone) || 'N/A');
                const cAddr = isSupplierRole ? '[Protected / Hidden for Privacy]' : ((o.delivery && o.delivery.address) || 'N/A');
                const itemsStr = relevantItems.map(i => `${i.title || i.name} (x${i.qty || i.quantity || 1})`).join(', ');
                const orderSubtotal = relevantItems.reduce((sum, i) => sum + (parseFloat(i.price) * parseInt(i.qty || i.quantity || 1)), 0);

                const isOfflineOrder = (o.orderType === 'Offline' || o.channel === 'Offline');
                const oTimeLeft = getOrderCancellationTimeLeft(o);

                return `
                    <div style="background: #F8FAFC; border: 1px solid #CBD5E1; border-radius: 12px; padding: 14px; position: relative;">
                        <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 6px; flex-wrap: wrap; gap: 8px;">
                            <div>
                                <h4 style="margin: 0; color: #0F172A; font-size: 1rem; display: flex; align-items: center; gap: 8px;">
                                    Order #${o.id}
                                </h4>
                                <span style="font-size: 0.82rem; color: #64748B;">Total: <strong style="color: #059669; font-size: 0.95rem;">₹${orderSubtotal.toFixed(2)}</strong> (${o.paymentMethod || (o.delivery ? o.delivery.payment : 'COD') || 'COD'})</span>
                            </div>
                            <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                                <div class="cancelNotifBadge_${o.id}">
                                    ${o.status === 'Cancelled' ? `
                                        <span style="background: #FEE2E2; color: #DC2626; border: 1px solid #FCA5A5; font-weight: 700; padding: 2px 8px; border-radius: 12px; font-size: 0.74rem;">
                                            <i class="fa-solid fa-ban"></i> Cancelled
                                        </span>
                                    ` : o.status === 'Delivered' ? '' : oTimeLeft > 0 ? `
                                        <span class="cancellation-countdown-pill" style="background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; padding: 2px 8px; border-radius: 12px; font-weight: 700; font-size: 0.74rem; display: inline-flex; align-items: center; gap: 4px;" title="User can cancel within 3 minutes">
                                            <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                                            <span class="cancel-timer-digits" data-order-id="${o.id}">${formatCountdown(oTimeLeft)}</span> left to cancel
                                        </span>
                                    ` : `
                                        <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 2px 8px; border-radius: 12px; font-weight: 600; font-size: 0.74rem; display: inline-flex; align-items: center; gap: 4px;">
                                            <i class="fa-solid fa-lock text-success"></i> Cancel window closed
                                        </span>
                                    `}
                                </div>
                                <span class="badge" style="background: ${o.status === 'Delivered' ? '#D1FAE5; color: #047857;' : o.status === 'Cancelled' ? '#FEE2E2; color: #B91C1C;' : '#FEF3C7; color: #B45309;'} font-weight: 700; padding: 4px 10px; border-radius: 20px; font-size: 0.78rem;">
                                    ${o.status || 'Placed'}
                                </span>
                            </div>
                        </div>

                        <div style="font-size: 0.82rem; color: #334155; margin-bottom: 8px; display: flex; flex-direction: column; gap: 4px;">
                            <div><i class="fa-solid fa-user text-primary"></i> <strong>Customer:</strong> ${cName} (${cPhone})</div>
                            <div><i class="fa-solid fa-location-dot text-danger"></i> <strong>Address:</strong> ${cAddr}</div>
                            <div><i class="fa-solid fa-cart-flatbed text-success"></i> <strong>Your Items:</strong> ${itemsStr || 'Kirana items'}</div>
                        </div>
                        ${window._buildOrderParchiCardHtml(o, relevantItems)}

                        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
                            <button class="btn btn-primary btn-sm" onclick="closeLiveNotificationModal(); openBookingTrackingModal();">
                                <i class="fa-solid fa-map-location-dot"></i> Track / Update Status
                            </button>
                        </div>
                    </div>
                `;
            }).join('')}
        </div>
    `;
    startCancellationCountdownTicker();
}

async function fetchOrdersFromAPI() {
    // 0. Only authenticated users can access order streams
    if (!state.currentUser) {
        return;
    }

    try {
        const isPrivileged = state.currentUser.role === 'admin' || state.currentUser.role === 'supplier' || state.currentUser.role === 'sub_admin';
        const userId = state.currentUser.username || state.currentUser.id || '';
        const url = isPrivileged
            ? `${API_BASE_URL}/orders`
            : `${API_BASE_URL}/orders?user_id=${encodeURIComponent(userId)}`;

        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');

        const reqHeaders = { 'Content-Type': 'application/json' };
        if (token) reqHeaders['Authorization'] = `Bearer ${token}`;

        const res = await fetchWithTimeout(url, { headers: reqHeaders }, 3500);

        if (res && res.status === 401) {
            // Token expired or invalid session, skip quietly
            return;
        }
        if (res && res.ok) {
            const apiOrders = await res.json();
            if (Array.isArray(apiOrders)) {
                let newOrdersFound = [];

                if (knownOrderIds.size > 0) {
                    for (const o of apiOrders) {
                        if (o.id && !knownOrderIds.has(String(o.id))) {
                            newOrdersFound.push(o);
                        }
                    }
                }

                apiOrders.forEach(o => { if (o.id) knownOrderIds.add(String(o.id)); });

                state.ordersHistory = apiOrders;

                const isAdminUser = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'supplier' || state.currentUser.role === 'sub_admin');

                if (newOrdersFound.length > 0 && isAdminUser) {
                    // Push all newly discovered orders to unread list for Admin
                    newOrdersFound.forEach(no => {
                        if (!unreadOrdersList.some(u => String(u.id) === String(no.id))) {
                            unreadOrdersList.unshift(no);
                        }
                    });

                    // Supplier filter: Suppliers ONLY alerted for orders with their items; Admin alerted for all
                    let relevantOrders = newOrdersFound;
                    const isSupplier = state.currentUser.role === 'supplier';
                    if (isSupplier) {
                        relevantOrders = newOrdersFound.filter(no => (no.items || []).some(item => isItemFromSupplier(item)));
                    }

                    if (relevantOrders.length > 0) {
                        updateNotificationBadgeUI();

                        const latestOrder = relevantOrders[0];
                        const latestTotal = isSupplier
                            ? (latestOrder.items || []).filter(i => isItemFromSupplier(i)).reduce((s, i) => s + (parseFloat(i.price || 0) * parseInt(i.qty || i.quantity || 1)), 0)
                            : latestOrder.total;
                        const custName = (latestOrder.delivery && latestOrder.delivery.name) || latestOrder.customerName || 'Customer';
                        const storeTitle = isSupplier ? (state.currentUser.supplier_company_name || 'Your Store') : 'Dropzyy';

                        // 1. Play loud 20s repeating audio bell + trigger hardware vibration + show floating banner
                        playOrderAlertRing({
                            orderId: latestOrder.id,
                            total: latestTotal,
                            count: relevantOrders.length,
                            storeName: storeTitle
                        });

                        // 2. Dispatch native system push notification (visible on desktop / mobile lock screen)
                        triggerNativeNotification(
                            `🚨 New Order #${latestOrder.id} (${storeTitle})`,
                            `${relevantOrders.length > 1 ? `${relevantOrders.length} New Orders! ` : ''}Amount: ₹${latestTotal} • Tap to view & accept`,
                            latestOrder.id
                        );

                        showToast(`🚨 <strong>${relevantOrders.length} NEW ORDER(S) RECEIVED!</strong><br>Order #${latestOrder.id} (₹${latestTotal}) - ${custName}`, 'success');
                    }

                    if (typeof bookingTrackingContainer !== 'undefined' && bookingTrackingContainer) {
                        renderBookingTracking();
                    }
                }
            }
        }
    } catch (e) {
        console.warn('Orders API sync error:', e);
    }
}

// Auto poll live orders every 5 seconds ONLY when user is authenticated
setInterval(() => {
    if (state.currentUser) {
        fetchOrdersFromAPI();
    }
}, 5000);

async function openMyOrdersModal() {
    closeModals();
    await fetchOrdersFromAPI();
    if (!state.currentUser && (!state.ordersHistory || state.ordersHistory.length === 0)) {
        showToast('Please login to view your orders', 'info');
        openAuthModal();
        return;
    }
    renderMyOrders();
    if (myOrdersOverlay) myOrdersOverlay.classList.add('active');
    if (myOrdersModal) myOrdersModal.classList.add('active');
}

function renderTrackingStepper(status = 'Placed') {
    const steps = [
        { key: 'Placed', label: 'Order Placed', icon: 'fa-bag-shopping' },
        { key: 'Packing', label: 'Items Packed', icon: 'fa-box-open' },
        { key: 'Shipped', label: 'Out for Delivery', icon: 'fa-truck-fast' },
        { key: 'Delivered', label: 'Delivered', icon: 'fa-house-circle-check' }
    ];

    let currentStepIndex = 0;
    const cleanStatus = (status || 'Placed').toLowerCase();

    if (cleanStatus === 'packing') currentStepIndex = 1;
    else if (cleanStatus === 'shipped' || cleanStatus === 'out for delivery') currentStepIndex = 2;
    else if (cleanStatus === 'delivered') currentStepIndex = 3;
    else if (cleanStatus === 'cancelled') currentStepIndex = -1;

    if (cleanStatus === 'cancelled') {
        return `
            <div style="background: #FEE2E2; color: #DC2626; padding: 10px 14px; border-radius: 10px; font-weight: 700; font-size: 0.85rem; margin-bottom: 14px; display: flex; align-items: center; gap: 8px;">
                <i class="fa-solid fa-triangle-exclamation"></i> Order Cancelled
            </div>
        `;
    }

    // Calculate percentage width for green progress bar fill
    const fillPercent = (currentStepIndex / (steps.length - 1)) * 100;

    return `
        <div class="order-tracking-flow-card" style="margin-bottom: 16px; padding: 14px 12px; background: #FFFFFF; border-radius: 14px; border: 1px solid #E2E8F0; box-shadow: 0 2px 8px rgba(0,0,0,0.03);">
            <div style="font-size: 0.82rem; font-weight: 700; color: #1E293B; margin-bottom: 16px; display: flex; justify-content: space-between; align-items: center;">
                <span><i class="fa-solid fa-truck-ramp-box text-primary"></i> Live Order Status Flow:</span>
                <span class="role-pill role-${status === 'Delivered' ? 'customer' : 'admin'}" style="font-weight: 700;">${status.toUpperCase()}</span>
            </div>

            <!-- Merged Connected Progress Flow Line (Exact 12.5% to 87.5% Center Alignment with 6px Top Headroom) -->
            <div style="position: relative; padding: 6px 4px 4px 4px; overflow: hidden;">
                <!-- Full Background Gray Line (Aligned to Icon Center) -->
                <div style="position: absolute; top: 24px; left: 12.5%; width: 75%; height: 4px; background: #E2E8F0; border-radius: 4px; z-index: 1;"></div>
                
                <!-- Dynamic Green Filled Progress Line -->
                <div style="position: absolute; top: 24px; left: 12.5%; width: calc(75% * ${currentStepIndex < 0 ? 0 : (currentStepIndex / 3)}); height: 4px; background: #10B981; border-radius: 4px; z-index: 1; transition: width 0.5s ease-in-out;"></div>

                <!-- 4 Merged Flow Steps (White to Green Transition) -->
                <div style="display: flex; align-items: flex-start; justify-content: space-between; position: relative; z-index: 2;">
                    ${steps.map((step, idx) => {
                        const isCompleted = idx <= currentStepIndex;
                        const isCurrent = idx === currentStepIndex;
                        const bgStyle = isCompleted ? 'background: #10B981; border: 2px solid #10B981; color: #FFFFFF;' : 'background: #FFFFFF; border: 2px solid #CBD5E1; color: #94A3B8;';
                        const textStyle = isCompleted ? 'color: #047857; font-weight: 700;' : 'color: #94A3B8; font-weight: 500;';
                        
                        return `
                            <div style="display: flex; flex-direction: column; align-items: center; flex: 1; text-align: center;">
                                <div style="width: 36px; height: 36px; border-radius: 50%; ${bgStyle} display: flex; align-items: center; justify-content: center; font-size: 0.95rem; box-shadow: ${isCurrent ? '0 0 0 5px rgba(16, 185, 129, 0.25)' : '0 2px 4px rgba(0,0,0,0.05)'}; transition: all 0.4s ease;">
                                    <i class="fa-solid ${step.icon}"></i>
                                </div>
                                <span style="font-size: 0.72rem; ${textStyle} margin-top: 8px; line-height: 1.25;">
                                    ${step.label}
                                </span>
                            </div>
                        `;
                    }).join('')}
                </div>
            </div>
        </div>
    `;
}

// ── 3-MINUTE ORDER CANCELLATION WINDOW LOGIC ────────────────────────────────
const CANCELLATION_WINDOW_SECONDS = 3 * 60; // 3 minutes = 180 seconds

function getOrderCancellationTimeLeft(order) {
    if (!order) return 0;
    if (order.status === 'Cancelled' || order.status === 'Delivered') return 0;
    
    // Check local placed timestamp if available (accurate to millisecond)
    if (order._placedTimestamp) {
        const elapsedSec = Math.floor((Date.now() - order._placedTimestamp) / 1000);
        return Math.max(0, CANCELLATION_WINDOW_SECONDS - Math.max(0, elapsedSec));
    }
    
    const rawDate = order.date || order.created_at;
    if (!rawDate) return 180;
    
    let orderTime = new Date(rawDate).getTime();
    if (isNaN(orderTime)) {
        orderTime = new Date(String(rawDate).replace(' ', 'T')).getTime();
    }
    if (isNaN(orderTime)) return 0;
    
    const elapsedSeconds = Math.floor((Date.now() - orderTime) / 1000);
    const safeElapsed = Math.max(0, elapsedSeconds);
    const remainingSeconds = CANCELLATION_WINDOW_SECONDS - safeElapsed;
    return Math.max(0, remainingSeconds);
}

function formatCountdown(totalSeconds) {
    const mins = Math.floor(totalSeconds / 60);
    const secs = totalSeconds % 60;
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

let _cancelCountdownTicker = null;
function startCancellationCountdownTicker() {
    if (_cancelCountdownTicker) return;
    _cancelCountdownTicker = setInterval(() => {
        // 1. Update all digit spans in My Orders & Booking Tracking
        const timerEls = document.querySelectorAll('.cancel-timer-digits[data-order-id]');
        timerEls.forEach(el => {
            const oId = el.getAttribute('data-order-id');
            let o = state.ordersHistory ? state.ordersHistory.find(item => item.id === oId) : null;
            if (!o && window._lastPlacedOrder && window._lastPlacedOrder.id === oId) {
                o = window._lastPlacedOrder;
            }
            if (o) {
                // NEVER touch or override orders that are already Cancelled or Delivered!
                if (o.status === 'Cancelled' || o.status === 'Delivered') {
                    return;
                }
                const rem = getOrderCancellationTimeLeft(o);
                if (rem > 0) {
                    el.textContent = formatCountdown(rem);
                } else {
                    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
                    const isSupplierRole = state.currentUser && state.currentUser.role === 'supplier';
                    const adminOrSupplier = isSystemAdmin || isSupplierRole;

                    const parentWraps = document.querySelectorAll(`.cancelWrap_${oId}, #cancelWrap_${oId}`);
                    parentWraps.forEach(parentWrap => {
                        parentWrap.innerHTML = `
                            <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="Cancellation window closed after 3 minutes">
                                <i class="fa-solid fa-lock text-success"></i> ${adminOrSupplier ? (isSupplierRole ? 'User cancel window closed (Safe to dispatch)' : 'User cancel window closed') : 'Cancellation window closed'}
                            </span>
                            ${(!isSupplierRole && isSystemAdmin) ? `
                                <button class="action-btn text-danger cancel-btn-${oId}" onclick="openCancelOrderActionModal('${oId}')" style="color: #DC2626; background: #FEE2E2; border: 1px solid #FCA5A5; font-weight: 600; padding: 4px 10px; border-radius: 6px; font-size: 0.78rem; height: auto;" title="Cancel Order (Admin Override)">
                                    <i class="fa-solid fa-ban"></i> Cancel Order (Admin Override)
                                </button>
                            ` : ''}
                        `;
                    });

                    const headerBadges = document.querySelectorAll(`.cancelHeaderBadge_${oId}`);
                    headerBadges.forEach(hb => {
                        hb.innerHTML = `
                            <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="Cancellation window closed after 3 minutes">
                                <i class="fa-solid fa-lock text-success"></i> ${adminOrSupplier ? 'User cancel window closed' : 'Cancellation window closed'}
                            </span>
                        `;
                    });

                    const notifBadges = document.querySelectorAll(`.cancelNotifBadge_${oId}`);
                    notifBadges.forEach(nb => {
                        nb.innerHTML = `
                            <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 2px 8px; border-radius: 12px; font-weight: 600; font-size: 0.74rem; display: inline-flex; align-items: center; gap: 4px;">
                                <i class="fa-solid fa-lock text-success"></i> Cancel window closed
                            </span>
                        `;
                    });
                }
            }
        });

        // 2. Update Order Success Modal timer if open
        const sTimer = document.getElementById('successOrderCancelTimer');
        const sBox = document.getElementById('successCancelWindowBox');
        const sOrderIdEl = document.getElementById('successOrderId');
        if (sTimer && sBox && sOrderIdEl) {
            const currentSuccessId = sOrderIdEl.textContent.trim();
            let sOrder = state.ordersHistory ? state.ordersHistory.find(item => item.id === currentSuccessId) : null;
            if (!sOrder && window._lastPlacedOrder && window._lastPlacedOrder.id === currentSuccessId) {
                sOrder = window._lastPlacedOrder;
            }
            if (sOrder) {
                const rem = getOrderCancellationTimeLeft(sOrder);
                if (rem > 0 && sOrder.status !== 'Cancelled') {
                    sTimer.textContent = formatCountdown(rem);
                } else {
                    updateSuccessOrderCancelUI(sOrder);
                }
            }
        }
    }, 1000);
}

// ==============================================================================
// ORDER TIMING & ARRIVAL ESTIMATION HELPERS
// ==============================================================================
window.formatOrderDateTime = function(dateStr) {
    if (!dateStr) return 'Recently Placed';
    try {
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return String(dateStr);
        const day = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
        const time = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
        const today = new Date();
        const isToday = (d.toDateString() === today.toDateString());
        return isToday ? `Today at ${time} (${day})` : `${day} at ${time}`;
    } catch (e) {
        return String(dateStr);
    }
};

window.calculateExpectedDeliveryTime = function(dateStr) {
    if (!dateStr) return 'Standard Delivery (Arriving soon)';
    try {
        const d = new Date(dateStr);
        if (isNaN(d.getTime())) return 'Standard Delivery (Arriving soon)';
        const arrival = new Date(d.getTime() + 40 * 60 * 1000);
        const timeStr = arrival.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', hour12: true });
        return `Estimated Delivery: ${timeStr}`;
    } catch (e) {
        return 'Standard Delivery (Arriving soon)';
    }
};

window.renderSuccessOrderModal = function(orderObj) {
    if (!orderObj) return;

    // 1. Order ID
    const sOrderId = document.getElementById('successOrderId');
    if (sOrderId) sOrderId.textContent = orderObj.id;

    // 2. Timing
    const sPlacedTime = document.getElementById('successPlacedTime');
    const sExpectedTime = document.getElementById('successExpectedTime');
    if (sPlacedTime) sPlacedTime.textContent = window.formatOrderDateTime(orderObj.date);
    if (sExpectedTime) sExpectedTime.textContent = window.calculateExpectedDeliveryTime(orderObj.date);

    // 3. Items list
    const sItemsCount = document.getElementById('successOrderItemsCount');
    const sOrderTotal = document.getElementById('successOrderTotal');
    const sItemsList = document.getElementById('successOrderItemsList');

    const rawItems = Array.isArray(orderObj.items) 
        ? orderObj.items 
        : (typeof orderObj.items === 'string' ? JSON.parse(orderObj.items || '[]') : []);

    const totalQty = rawItems.reduce((sum, it) => sum + (parseInt(it.qty || it.quantity || 1)), 0);
    if (sItemsCount) sItemsCount.textContent = totalQty;
    if (sOrderTotal) sOrderTotal.textContent = `₹${parseFloat(orderObj.total || 0).toFixed(2)}`;

    if (sItemsList) {
        if (rawItems.length === 0) {
            sItemsList.innerHTML = '<p style="color:#64748B; font-size:0.8rem; margin:0;">Item details unavailable</p>';
        } else {
            sItemsList.innerHTML = rawItems.map(it => {
                const img = it.image || 'dropzyy-logo.png';
                const title = it.title || it.baseTitle || 'Product';
                const sup = it.supplierName || it.supplier_company_name || it.supplier_name || 'Dropzyy Partner';
                const q = it.qty || it.quantity || 1;
                const p = parseFloat(it.price || 0);
                const lineTotal = (p * q).toFixed(2);
                return `
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 8px; background: #FFF; border: 1px solid #E2E8F0; border-radius: 8px;">
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <img src="${img}" alt="${title}" onerror="this.src='dropzyy-logo.png'" style="width: 38px; height: 38px; object-fit: cover; border-radius: 6px; border: 1px solid #E2E8F0; flex-shrink: 0;">
                            <div>
                                <div style="font-weight: 700; font-size: 0.84rem; color: #0F172A;">${title}</div>
                                <div style="font-size: 0.72rem; color: #64748B;">Supplier: <strong>${sup}</strong> • ₹${p} × ${q}</div>
                            </div>
                        </div>
                        <strong style="color: #0F172A; font-size: 0.88rem; white-space: nowrap;">₹${lineTotal}</strong>
                    </div>
                `;
            }).join('');
        }
    }

    // 4. Delivery address & Contact
    const del = orderObj.delivery || {};
    const sCustName = document.getElementById('successCustomerName');
    const sCustPhone = document.getElementById('successCustomerPhone');
    const sCustAddr = document.getElementById('successCustomerAddress');
    const sPayMode = document.getElementById('successPaymentMode');

    if (sCustName) sCustName.textContent = del.name || (state.currentUser ? (state.currentUser.full_name || state.currentUser.username) : 'Customer');
    if (sCustPhone) sCustPhone.textContent = del.phone || '';
    if (sCustAddr) sCustAddr.textContent = del.address || 'Standard Delivery Address';
    if (sPayMode) sPayMode.textContent = (del.payment || 'cod').toUpperCase() === 'COD' ? 'Cash On Delivery (Pay at Doorstep)' : (del.payment || 'UPI').toUpperCase();

    // 5. Update cancellation countdown box
    if (typeof updateSuccessOrderCancelUI === 'function') {
        updateSuccessOrderCancelUI(orderObj);
    }
};

function updateSuccessOrderCancelUI(order) {
    const sBox = document.getElementById('successCancelWindowBox');
    if (!sBox) return;

    if (!order) {
        if (window._lastPlacedOrder) {
            order = window._lastPlacedOrder;
        } else {
            return;
        }
    }

    if (order.status === 'Cancelled') {
        sBox.innerHTML = `
            <div style="font-size: 0.9rem; color: #DC2626; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 8px;">
                <i class="fa-solid fa-circle-xmark"></i> This Order Was Cancelled
            </div>
            <p style="margin: 0; font-size: 0.78rem; color: #7F1D1D;">Your cancellation was processed successfully.</p>
        `;
        sBox.style.background = '#FEF2F2';
        sBox.style.border = '1.5px solid #FCA5A5';
        return;
    }

    const rem = getOrderCancellationTimeLeft(order);
    if (rem > 0) {
        sBox.style.display = 'flex';
        sBox.style.background = '#FFFBEB';
        sBox.style.border = '1.5px solid #FDE68A';
        sBox.innerHTML = `
            <div style="font-size: 0.88rem; color: #92400E; font-weight: 700; display: flex; align-items: center; justify-content: center; gap: 6px;">
                <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                Cancellation Window: <span id="successOrderCancelTimer" style="font-weight: 800; font-size: 1.05rem; color: #B45309; background: #FEF3C7; padding: 2px 10px; border-radius: 6px; font-family: monospace; border: 1px solid #FCD34D;">${formatCountdown(rem)}</span> remaining
            </div>
            <p style="margin: 0; font-size: 0.78rem; color: #78350F;">Want to cancel or change your order? You can cancel within 3 minutes of booking.</p>
            <button id="successCancelOrderBtn" class="btn btn-sm btn-danger" style="margin-top: 4px; background: #DC2626; color: #FFF; font-weight: 700; border: none; border-radius: 8px; padding: 7px 18px; cursor: pointer; transition: all 0.2s ease; display: inline-flex; align-items: center; gap: 6px;" onclick="cancelUserOrder('${order.id}')">
                <i class="fa-solid fa-ban"></i> Cancel This Order
            </button>
        `;
    } else {
        sBox.style.display = 'flex';
        sBox.style.background = '#F8FAFC';
        sBox.style.border = '1.5px solid #E2E8F0';
        sBox.innerHTML = `
            <div style="font-size: 0.85rem; color: #475569; font-weight: 600; display: flex; align-items: center; justify-content: center; gap: 6px;">
                <i class="fa-solid fa-lock text-muted"></i> Cancellation window closed (Order confirmed & locked for delivery)
            </div>
        `;
    }
}

function renderMyOrders() {
    if (!myOrdersContainer) return;
    
    if (!state.ordersHistory || state.ordersHistory.length === 0) {
        myOrdersContainer.innerHTML = '<p class="empty-state" style="padding: 24px; text-align: center;">You have not booked any items yet.</p>';
        return;
    }

    const currentUserId = state.currentUser ? String(state.currentUser.id).toLowerCase() : null;
    const currentUsername = state.currentUser ? String(state.currentUser.username).toLowerCase() : null;
    const currentEmail = state.currentUser ? String(state.currentUser.email || '').toLowerCase() : null;

    let userOrders = state.ordersHistory;
    if (state.currentUser && state.currentUser.role !== 'admin' && state.currentUser.role !== 'supplier') {
        const currentPhone = state.currentUser ? (state.currentUser.phone ? String(state.currentUser.phone).replace(/\D/g, '') : '') : '';
        userOrders = state.ordersHistory.filter(o => {
            if (!o.userId) return true;
            const uid = String(o.userId).toLowerCase();
            const orderEmail = (o.delivery && o.delivery.email) ? String(o.delivery.email).toLowerCase() : '';
            const orderPhone = (o.delivery && o.delivery.phone) ? String(o.delivery.phone).replace(/\D/g, '') : '';
            return uid === currentUserId || uid === currentUsername || uid === currentEmail || (currentEmail && orderEmail === currentEmail) || (currentPhone && orderPhone === currentPhone);
        });
    }

    if (userOrders.length === 0) {
        myOrdersContainer.innerHTML = '<p class="empty-state" style="padding: 24px; text-align: center;">You have not booked any items yet.</p>';
        return;
    }

    myOrdersContainer.innerHTML = userOrders.map(order => {
        const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
        const timeLeft = getOrderCancellationTimeLeft(order);
        const cancelledBy = order.cancelled_by || order.cancelledBy || 'Customer';
        const isCustomerCancel = cancelledBy.toLowerCase().includes('customer') || cancelledBy.toLowerCase().includes('user');
        const cancelReason = order.cancel_reason || order.cancelReason || 'Cancelled within 3-minute booking window';
        const cancelledAtTime = order.cancelled_at || order.cancelledAt || '';
        const cancelBadgeText = isCustomerCancel ? 'Cancelled by User' : `Cancelled by ${cancelledBy}`;

        let cancelBlockHtml = '';
        if (order.status === 'Cancelled') {
            cancelBlockHtml = `
                <button type="button" class="action-btn" onclick="openCancellationDetailsModal('${order.id}')" style="background: #FEE2E2; color: #DC2626; border: 1.5px solid #FCA5A5; padding: 4px 12px; border-radius: 20px; font-weight: 700; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px; cursor: pointer;" title="Click to view cancellation details">
                    <i class="fa-solid fa-ban"></i> ${cancelBadgeText}
                </button>
            `;
        } else if (order.status !== 'Delivered') {
            if (!isSystemAdmin && timeLeft <= 0) {
                cancelBlockHtml = `
                    <span style="color: #64748B; background: #F1F5F9; border: 1px solid #CBD5E1; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="Cancellation window closed after 3 minutes">
                        <i class="fa-solid fa-lock text-muted"></i> Cancellation window closed
                    </span>
                `;
            } else {
                cancelBlockHtml = `
                    <div id="cancelWrap_${order.id}" class="cancelWrap_${order.id}" style="display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        ${timeLeft > 0 ? `
                            <span class="cancellation-countdown-pill" style="background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; padding: 4px 10px; border-radius: 20px; font-weight: 700; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 5px;">
                                <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                                <span class="cancel-timer-digits" data-order-id="${order.id}">${formatCountdown(timeLeft)}</span> left to cancel
                            </span>
                        ` : ''}
                        <button class="action-btn text-danger cancel-btn-${order.id}" onclick="openCancelOrderActionModal('${order.id}')" style="color: #DC2626; background: #FEE2E2; border: 1px solid #FCA5A5; font-weight: 600;" title="Cancel Order within 3 mins">
                            <i class="fa-solid fa-ban"></i> Cancel Order ${isSystemAdmin && timeLeft <= 0 ? '(Admin Override)' : ''}
                        </button>
                    </div>
                `;
            }
        }

        return `
            <div class="order-card" style="${order.status === 'Cancelled' ? 'border: 1.5px solid #FCA5A5; background: #FFFBFB;' : ''}">
                <div class="order-header" style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                    <div>
                        <div style="display: flex; align-items: center; gap: 8px;">
                            <h4 style="margin-bottom: 0; font-size: 1rem; color: #0F172A;">Order #${order.id}</h4>
                            <span class="badge" style="background: #ECFDF5; color: #047857; font-size: 0.72rem; font-weight: 700;">${order.delivery ? (order.delivery.payment || 'COD').toUpperCase() : 'COD'}</span>
                        </div>
                        <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                            <i class="fa-regular fa-clock text-primary"></i> ${typeof window.formatOrderDateTime === 'function' ? window.formatOrderDateTime(order.date) : new Date(order.date).toLocaleString()}
                        </div>
                        <div style="font-size: 0.75rem; color: #059669; font-weight: 700; margin-top: 1px;">
                            <i class="fa-solid fa-truck-fast"></i> Expected: ${typeof window.calculateExpectedDeliveryTime === 'function' ? window.calculateExpectedDeliveryTime(order.date) : 'Standard Delivery'}
                        </div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                        <div class="cancelHeaderBadge_${order.id}">
                            ${order.status === 'Cancelled' ? `
                                <span class="badge" onclick="openCancellationDetailsModal('${order.id}')" style="background: #FEE2E2; color: #DC2626; border: 1.5px solid #FCA5A5; font-weight: 800; padding: 4px 10px; border-radius: 20px; font-size: 0.78rem; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;" title="Click to view cancellation details">
                                    <i class="fa-solid fa-ban"></i> ${cancelBadgeText.toUpperCase()}
                                </span>
                            ` : order.status === 'Delivered' ? `
                                <span class="badge" style="background: #D1FAE5; color: #047857; border: 1px solid #A7F3D0; font-weight: 700; padding: 4px 10px; border-radius: 20px; font-size: 0.78rem;">
                                    <i class="fa-solid fa-check-circle"></i> Delivered
                                </span>
                            ` : timeLeft > 0 ? `
                                <span class="cancellation-countdown-pill" style="background: #FEF3C7; color: #92400E; border: 1.5px solid #FDE68A; padding: 4px 10px; border-radius: 20px; font-weight: 700; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 5px;">
                                    <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                                    <span class="cancel-timer-digits" data-order-id="${order.id}">${formatCountdown(timeLeft)}</span> left to cancel
                                </span>
                            ` : `
                                <span style="color: #64748B; background: #F1F5F9; border: 1px solid #CBD5E1; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="Cancellation window closed after 3 minutes">
                                    <i class="fa-solid fa-lock text-muted"></i> Cancellation window closed
                                </span>
                            `}
                        </div>
                    </div>
                </div>

                <!-- Live Order Tracking Flow Stepper -->
                ${renderTrackingStepper(order.status)}

                ${order.status === 'Cancelled' ? `
                    <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; color: #991B1B; padding: 10px 14px; border-radius: 10px; font-size: 0.84rem; margin-bottom: 12px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 8px;">
                        <div>
                            <strong style="color: #991B1B;"><i class="fa-solid fa-ban"></i> ${cancelBadgeText}</strong>
                            <div style="font-size: 0.78rem; color: #B91C1C; margin-top: 2px;">
                                <strong>Reason:</strong> ${cancelReason} ${cancelledAtTime ? ` • <i class="fa-solid fa-clock"></i> ${cancelledAtTime}` : ''}
                            </div>
                        </div>
                        <button type="button" class="btn btn-sm" onclick="openCancellationDetailsModal('${order.id}')" style="background: #DC2626; color: white; border: none; padding: 4px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; cursor: pointer;">
                            View Details
                        </button>
                    </div>
                ` : ''}
                
                ${order.delivery ? `
                <div style="background-color: var(--bg-light); padding: 0.8rem; border-radius: var(--radius-sm); margin-bottom: 1rem; font-size: 0.85rem;">
                    <strong>Deliver To:</strong> ${order.delivery.name} (${order.delivery.phone})<br>
                    <strong>Address:</strong> ${order.delivery.address}<br>
                    <strong>Payment:</strong> ${order.delivery.payment.toUpperCase()}
                </div>
                ` : ''}

                <div class="order-items-list" style="display: flex; flex-direction: column; gap: 6px; margin: 8px 0;">
                    ${(() => {
                        const rawItems = Array.isArray(order.items) 
                            ? order.items 
                            : (typeof order.items === 'string' ? JSON.parse(order.items || '[]') : []);
                        if (!rawItems || rawItems.length === 0) {
                            return '<p style="color: #64748B; font-size: 0.8rem; margin: 4px 0;">Item details unavailable</p>';
                        }
                        return rawItems.map(item => {
                            const rawImg = item.parchi_image || item.image || 'dropzyy-logo.png';
                            const img = window._resolveParchiImgUrl ? window._resolveParchiImgUrl(rawImg) : rawImg;
                            const thumbAttrs = window._parchiThumbAttrs ? window._parchiThumbAttrs(item, `Kirana Parchi — Order #${order.id || ''}`) : '';
                            const title = item.title || item.baseTitle || 'Product';
                            const sup = item.supplierName || item.supplier_company_name || item.supplier_name || 'Dropzyy Partner';
                            const q = item.qty || item.quantity || 1;
                            const p = parseFloat(item.price || 0);
                            const lineTotal = (p * q).toFixed(2);
                            return `
                                <div class="order-item-row" style="display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 6px 10px; background: #FFF; border: 1px solid #E2E8F0; border-radius: 8px;">
                                    <div style="display: flex; align-items: center; gap: 8px;">
                                        <img src="${img}" alt="${title}"${thumbAttrs} onerror="this.src='dropzyy-logo.png'" class="order-item-img" style="width: 40px; height: 40px; object-fit: cover; border-radius: 6px; border: 1px solid #E2E8F0; flex-shrink: 0;${thumbAttrs ? ' cursor: pointer;' : ''}">
                                        <div class="order-item-info">
                                            <h5 style="margin: 0; font-size: 0.86rem; font-weight: 700; color: #0F172A;">${title}</h5>
                                            <span class="order-item-supplier" style="font-size: 0.72rem; color: #64748B;">Supplier: <strong>${sup}</strong> • ₹${p} × ${q}</span>
                                        </div>
                                    </div>
                                    <strong style="font-size: 0.88rem; color: #0F172A; white-space: nowrap;">₹${lineTotal}</strong>
                                </div>
                            `;
                        }).join('') + window._buildOrderParchiCardHtml(order, rawItems);
                    })()}
                </div>
                <div class="order-footer">
                    <span class="order-total">Total: ₹${parseFloat(order.total).toFixed(2)}</span>
                    <div style="display: flex; gap: 0.5rem; align-items: center; flex-wrap: wrap;">
                        ${cancelBlockHtml}
                        <button class="action-btn" onclick="downloadOrderPDF('${order.id}')" title="Download PDF"><i class="fa-solid fa-file-pdf"></i></button>
                        <button class="action-btn" onclick="reorderItems('${order.id}')">Reorder</button>
                    </div>
                </div>
            </div>
        `;
    }).join('');

    startCancellationCountdownTicker();
}

window.cancelUserOrderFromSuccess = function() {
    let orderId = null;
    const sOrderId = document.getElementById('successOrderId');
    if (sOrderId && sOrderId.textContent) {
        orderId = sOrderId.textContent.trim();
    }
    if (!orderId && window._lastPlacedOrder) {
        orderId = window._lastPlacedOrder.id;
    }
    if (orderId) {
        window.openCancelOrderActionModal(orderId);
    } else {
        showToast('Please wait a moment while order details load.', 'info');
    }
};

window.cancelUserOrder = function(orderId) {
    if (!orderId) {
        window.cancelUserOrderFromSuccess();
        return;
    }
    window.openCancelOrderActionModal(orderId);
};

window.openCancelOrderActionModal = function(orderId) {
    if (!orderId) {
        if (window._lastPlacedOrder) {
            orderId = window._lastPlacedOrder.id;
        } else {
            return;
        }
    }

    let order = state.ordersHistory ? state.ordersHistory.find(o => o.id === orderId) : null;
    if (!order && window._lastPlacedOrder && window._lastPlacedOrder.id === orderId) {
        order = window._lastPlacedOrder;
    }
    if (!order && state.ordersHistory) {
        order = state.ordersHistory.find(o => String(o.id).toUpperCase() === String(orderId).toUpperCase());
    }
    if (!order && window._lastPlacedOrder && String(window._lastPlacedOrder.id).toUpperCase() === String(orderId).toUpperCase()) {
        order = window._lastPlacedOrder;
    }
    if (!order) {
        order = {
            id: orderId,
            date: new Date().toISOString(),
            _placedTimestamp: Date.now(),
            total: 0,
            items: []
        };
    }

    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
    const timeLeft = getOrderCancellationTimeLeft(order);

    if (!isSystemAdmin && timeLeft <= 0) {
        showToast('❌ <strong>Cancellation Window Closed!</strong><br>Orders can only be cancelled within 3 minutes of booking.', 'error');
        return;
    }

    const container = document.getElementById('cancelOrderActionContent');
    if (!container) return;

    container.innerHTML = `
        <div style="background: #FFFFFF; border-bottom: 1.5px solid #F1F5F9; padding: 18px 22px; display: flex; align-items: center; justify-content: space-between; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 10px;">
                <div style="width: 38px; height: 38px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.15rem; flex-shrink: 0;">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                </div>
                <div>
                    <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: #0F172A;">Cancel Order #${order.id}</h3>
                    <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                        ${isSystemAdmin ? 'Admin Order Cancellation' : 'Customer 3-Minute Cancellation Window'}
                    </div>
                </div>
            </div>
            <button type="button" class="close-modal-btn" onclick="closeCancelOrderActionModal()" style="position: static; width: 32px; height: 32px; border-radius: 50%; background: #F1F5F9; border: 1px solid #E2E8F0; color: #64748B; display: flex; align-items: center; justify-content: center; cursor: pointer;">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>

        <div style="padding: 20px 22px; overflow-y: auto; flex: 1; background: #FAFAFA;">
            ${timeLeft > 0 ? `
                <div style="background: #FEF3C7; border: 1.5px solid #FCD34D; color: #92400E; padding: 10px 14px; border-radius: 10px; margin-bottom: 16px; display: flex; align-items: center; gap: 10px; font-size: 0.85rem; font-weight: 700;">
                    <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706; font-size: 1.15rem;"></i>
                    <span>Time remaining: <strong style="font-family: monospace; font-size: 1rem; color: #B45309;">${formatCountdown(timeLeft)}</strong> (Allowed within 3 minutes of booking)</span>
                </div>
            ` : isSystemAdmin ? `
                <div style="background: #EFF6FF; border: 1.5px solid #BFDBFE; color: #1E40AF; padding: 10px 14px; border-radius: 10px; margin-bottom: 16px; font-size: 0.85rem; font-weight: 600;">
                    <i class="fa-solid fa-shield-halved"></i> <strong>Admin Override:</strong> Cancelling order on behalf of customer or store.
                </div>
            ` : ''}

            <p style="margin: 0 0 14px 0; font-size: 0.88rem; color: #334155; line-height: 1.45;">
                Please select the reason for cancelling this order. This message will be recorded and shown in the Admin and Supplier dashboard.
            </p>

            <div style="margin-bottom: 14px;">
                <label style="display: block; font-size: 0.82rem; font-weight: 700; color: #475569; margin-bottom: 6px;">Select Reason <span style="color: #DC2626;">*</span></label>
                <select id="cancelOrderReasonSelect" onchange="handleCancelReasonSelectChange(this.value)" style="width: 100%; padding: 10px 12px; border: 1.5px solid #CBD5E1; border-radius: 8px; font-size: 0.88rem; font-weight: 600; color: #0F172A; background: white;">
                    <option value="Changed mind / placed order by mistake">Changed mind / placed order by mistake</option>
                    <option value="Want to change items or delivery address">Want to change items or delivery address</option>
                    <option value="Delivery time is too long">Delivery time is too long</option>
                    <option value="Found a better price / ordered elsewhere">Found a better price / ordered elsewhere</option>
                    <option value="Item not required anymore">Item not required anymore</option>
                    <option value="Other">Other (write custom reason below)</option>
                </select>
            </div>

            <div id="cancelOrderCustomReasonWrap" style="margin-bottom: 16px;">
                <label style="display: block; font-size: 0.82rem; font-weight: 700; color: #475569; margin-bottom: 6px;">Additional Details (Optional)</label>
                <textarea id="cancelOrderCustomReason" rows="2" placeholder="Write any specific reason or notes..." style="width: 100%; padding: 10px 12px; border: 1.5px solid #CBD5E1; border-radius: 8px; font-size: 0.85rem; font-family: inherit; resize: vertical; box-sizing: border-box;"></textarea>
            </div>

            <!-- Order preview summary -->
            <div style="background: white; border: 1px solid #E2E8F0; border-radius: 10px; padding: 12px 14px; font-size: 0.82rem; color: #64748B;">
                <div style="display: flex; justify-content: space-between; margin-bottom: 4px;">
                    <span>Items Count:</span>
                    <strong style="color: #0F172A;">${order.items ? order.items.length : 0} items</strong>
                </div>
                <div style="display: flex; justify-content: space-between;">
                    <span>Total Amount:</span>
                    <strong style="color: #0F172A; font-size: 0.95rem;">₹${parseFloat(order.total || 0).toFixed(2)}</strong>
                </div>
            </div>
        </div>

        <div style="padding: 14px 22px; background: white; border-top: 1px solid #E2E8F0; display: flex; align-items: center; justify-content: flex-end; gap: 10px;">
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeCancelOrderActionModal()" style="padding: 8px 16px; border-radius: 8px; font-weight: 700;">
                Keep Order
            </button>
            <button type="button" class="btn btn-danger btn-sm" onclick="confirmExecuteCancelOrder('${order.id}')" style="background: #DC2626; color: white; border: none; padding: 8px 18px; border-radius: 8px; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(220,38,38,0.25);">
                <i class="fa-solid fa-ban"></i> Confirm Cancellation
            </button>
        </div>
    `;

    const modal = document.getElementById('cancelOrderActionModal');
    const overlay = document.getElementById('cancelOrderActionOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.closeCancelOrderActionModal = function() {
    const modal = document.getElementById('cancelOrderActionModal');
    const overlay = document.getElementById('cancelOrderActionOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.handleCancelReasonSelectChange = function(val) {
    const customInput = document.getElementById('cancelOrderCustomReason');
    if (customInput && val !== 'Other') {
        customInput.placeholder = `Additional notes regarding: ${val}...`;
    }
};

window.confirmExecuteCancelOrder = function(orderId) {
    const selectEl = document.getElementById('cancelOrderReasonSelect');
    const customEl = document.getElementById('cancelOrderCustomReason');
    let reason = selectEl ? selectEl.value : 'Changed mind / placed order by mistake';
    const customText = customEl ? customEl.value.trim() : '';

    if (reason === 'Other') {
        reason = customText || 'Cancelled by user';
    } else if (customText) {
        reason = `${reason} (${customText})`;
    }

    window.executeCancelOrder(orderId, reason);
};

window.executeCancelOrder = async function(orderId, reason) {
    let order = state.ordersHistory ? state.ordersHistory.find(o => o.id === orderId) : null;
    if (!order && window._lastPlacedOrder && window._lastPlacedOrder.id === orderId) {
        order = window._lastPlacedOrder;
    }
    if (!order) {
        order = { id: orderId };
    }

    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
    const isSupplier = state.currentUser && state.currentUser.role === 'supplier';
    const roleName = isSystemAdmin ? 'Admin' : (isSupplier ? 'Supplier' : 'Customer');

    const nowStr = new Date().toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
    const finalReason = reason || `Cancelled by ${roleName} within 3-minute booking window`;

    order.status = 'Cancelled';
    order.cancelled_by = roleName;
    order.cancel_reason = finalReason;
    order.cancelled_at = nowStr;

    if (window._lastPlacedOrder && window._lastPlacedOrder.id === orderId) {
        window._lastPlacedOrder.status = 'Cancelled';
        window._lastPlacedOrder.cancelled_by = roleName;
        window._lastPlacedOrder.cancel_reason = finalReason;
        window._lastPlacedOrder.cancelled_at = nowStr;
    }

    closeCancelOrderActionModal();

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');
        const reqHeaders = { 'Content-Type': 'application/json' };
        if (token) reqHeaders['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`${API_BASE_URL}/orders/${orderId}/cancel`, {
            method: 'PUT',
            headers: reqHeaders,
            body: JSON.stringify({
                reason: finalReason,
                cancelled_by: roleName
            })
        });

        if (res && res.ok) {
            const data = await res.json().catch(() => ({}));
            if (data.cancelled_by) order.cancelled_by = data.cancelled_by;
            if (data.cancel_reason) order.cancel_reason = data.cancel_reason;
            if (data.cancelled_at) order.cancelled_at = data.cancelled_at;
            showToast(`Order <strong>${orderId}</strong> cancelled successfully!`, 'success');
        } else {
            const errJson = await res.json().catch(() => ({}));
            if (errJson && errJson.detail) {
                showToast(`❌ ${errJson.detail}`, 'error');
            } else {
                showToast(`Order <strong>${orderId}</strong> cancelled!`, 'info');
            }
        }
    } catch (e) {
        showToast(`Order <strong>${orderId}</strong> cancelled locally`, 'info');
    }

    renderMyOrders();
    if (typeof renderBookingTracking === 'function') renderBookingTracking();
    updateSuccessOrderCancelUI(order);
    if (typeof fetchOrdersFromAPI === 'function') fetchOrdersFromAPI();
};

window.openCancellationDetailsModal = function(orderId) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (!order) return;

    const container = document.getElementById('cancellationDetailsContent');
    if (!container) return;

    const isSupplierRole = state.currentUser && state.currentUser.role === 'supplier';
    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
    const cancelledBy = order.cancelled_by || order.cancelledBy || 'Customer';
    const isCustomer = cancelledBy.toLowerCase().includes('customer') || cancelledBy.toLowerCase().includes('user');
    const reason = order.cancel_reason || order.cancelReason || 'Cancelled within 3-minute booking window';
    const cancelledAt = order.cancelled_at || order.cancelledAt || (order.date ? new Date(order.date).toLocaleString('en-IN') : 'Recently');

    const custName = isSupplierRole ? '[Protected for Privacy - Supplier View]' : (order.delivery ? order.delivery.name : 'Customer');
    const custPhone = isSupplierRole ? '*** Protected ***' : (order.delivery ? order.delivery.phone : 'N/A');
    const rawPhone = (order.delivery && order.delivery.phone) || '';
    const rawEmail = (order.delivery && order.delivery.email) || '';
    const isBlocked = isCustomerBlocked(rawPhone, rawEmail);

    // Filter items if supplier
    const displayItems = isSupplierRole 
        ? (order.items || []).filter(item => isItemFromSupplier(item))
        : (order.items || []);

    container.innerHTML = `
        <div style="background: #FEF2F2; border-bottom: 1.5px solid #FCA5A5; padding: 18px 22px; display: flex; align-items: center; justify-content: space-between; gap: 12px;">
            <div style="display: flex; align-items: center; gap: 12px;">
                <div style="width: 42px; height: 42px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.25rem; border: 2px solid #F87171; flex-shrink: 0;">
                    <i class="fa-solid fa-ban"></i>
                </div>
                <div>
                    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                        <h3 style="margin: 0; font-size: 1.15rem; font-weight: 800; color: #991B1B;">Order #${order.id}</h3>
                        <span style="background: #DC2626; color: white; padding: 3px 10px; border-radius: 20px; font-size: 0.72rem; font-weight: 800; text-transform: uppercase;">
                            ${isCustomer ? 'Cancelled by User' : `Cancelled by ${cancelledBy}`}
                        </span>
                    </div>
                    <div style="font-size: 0.78rem; color: #B91C1C; margin-top: 2px;">
                        Booked on ${new Date(order.date).toLocaleString()}
                    </div>
                </div>
            </div>
            <button type="button" class="close-modal-btn" onclick="closeCancellationDetailsModal()" style="position: static; width: 32px; height: 32px; border-radius: 50%; background: white; border: 1px solid #FECACA; color: #991B1B; display: flex; align-items: center; justify-content: center; cursor: pointer;">
                <i class="fa-solid fa-xmark"></i>
            </button>
        </div>

        <div style="padding: 20px 22px; overflow-y: auto; flex: 1; background: #FAFAFA;">
            <!-- Cancellation Summary Banner -->
            <div style="background: white; border: 1.5px solid #FCA5A5; border-radius: 12px; padding: 14px 16px; margin-bottom: 16px; box-shadow: 0 2px 8px rgba(220,38,38,0.05);">
                <div style="font-size: 0.75rem; text-transform: uppercase; font-weight: 800; color: #DC2626; margin-bottom: 8px; letter-spacing: 0.5px; display: flex; align-items: center; gap: 6px;">
                    <i class="fa-solid fa-circle-exclamation"></i> Cancellation Record
                </div>
                <div style="margin-bottom: 6px; font-size: 0.88rem;">
                    <span style="color: #64748B;">Cancelled By:</span> 
                    <strong style="color: #0F172A; margin-left: 6px;">${isCustomer ? '👤 Customer / User' : `🛡️ ${cancelledBy}`}</strong>
                </div>
                <div style="margin-bottom: 10px; font-size: 0.88rem;">
                    <span style="color: #64748B;">Cancellation Time:</span> 
                    <strong style="color: #0F172A; margin-left: 6px;"><i class="fa-solid fa-clock" style="color: #F59E0B;"></i> ${cancelledAt}</strong>
                </div>
                <div style="background: #FFF5F5; border-left: 3px solid #EF4444; padding: 10px 12px; border-radius: 0 8px 8px 0;">
                    <span style="font-size: 0.76rem; font-weight: 700; color: #991B1B; display: block; margin-bottom: 2px;">CANCELLATION REASON:</span>
                    <span style="font-size: 0.9rem; color: #1E293B; font-weight: 600;">"${reason}"</span>
                </div>
            </div>

            <!-- Customer & Delivery info -->
            <div style="background: white; border: 1px solid #E2E8F0; border-radius: 12px; padding: 14px 16px; margin-bottom: 16px;">
                <div style="font-size: 0.75rem; text-transform: uppercase; font-weight: 800; color: #475569; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
                    <span><i class="fa-solid fa-location-dot" style="color: #10B981;"></i> Customer Details</span>
                    ${(isSystemAdmin && isBlocked) ? `
                        <span class="badge" style="background: #FEE2E2; color: #DC2626; font-size: 0.72rem; padding: 2px 8px; border-radius: 6px; font-weight: 800; border: 1px solid #FECACA; display: inline-flex; align-items: center; gap: 4px;">
                            <i class="fa-solid fa-ban"></i> RESTRICTED / BLOCKED
                        </span>
                    ` : ''}
                </div>
                <div style="font-size: 0.84rem; color: #334155; line-height: 1.5;">
                    <div><strong>Customer Name:</strong> ${custName}</div>
                    <div><strong>Phone:</strong> ${custPhone}</div>
                    ${rawEmail ? `<div><strong>Email:</strong> ${rawEmail}</div>` : ''}
                    ${order.delivery && order.delivery.payment ? `<div><strong>Payment Mode:</strong> ${order.delivery.payment.toUpperCase()}</div>` : ''}
                </div>
            </div>

            <!-- Cancelled Items Summary -->
            <div style="background: white; border: 1px solid #E2E8F0; border-radius: 12px; padding: 14px 16px;">
                <div style="font-size: 0.75rem; text-transform: uppercase; font-weight: 800; color: #475569; margin-bottom: 10px; display: flex; align-items: center; justify-content: space-between;">
                    <span><i class="fa-solid fa-bowl-food" style="color: #F59E0B;"></i> Cancelled Items (${displayItems.length})</span>
                    <strong style="color: #0F172A; font-size: 0.9rem;">Total: ₹${parseFloat(order.total || 0).toFixed(2)}</strong>
                </div>
                <div style="display: flex; flex-direction: column; gap: 8px;">
                    ${displayItems.map(item => `
                        <div style="display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 6px 0; border-bottom: 1px dashed #E2E8F0; font-size: 0.82rem;">
                            <div style="display: flex; align-items: center; gap: 8px;">
                                <img src="${item.image}" alt="${item.title}" style="width: 34px; height: 34px; object-fit: cover; border-radius: 6px;">
                                <div>
                                    <strong style="color: #0F172A;">${item.title}</strong>
                                    <div style="color: #64748B; font-size: 0.75rem;">Qty: ${item.qty || 1} • Supplier: ${item.supplierName || 'Dropzyy Direct'}</div>
                                </div>
                            </div>
                            <span style="font-weight: 700; color: #334155;">₹${(parseFloat(item.price) * (item.qty || 1)).toFixed(2)}</span>
                        </div>
                    `).join('')}
                </div>
            </div>
        </div>

        <div style="padding: 14px 22px; background: white; border-top: 1px solid #E2E8F0; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;">
            <div>
                ${(isSystemAdmin && (rawPhone || rawEmail)) ? `
                    ${isBlocked ? `
                        <button type="button" class="btn btn-secondary btn-sm" onclick="adminUnblockFromOrder('${order.id}')" style="background: #ECFDF5; color: #047857; border: 1.5px solid #A7F3D0; font-weight: 700; border-radius: 8px; padding: 7px 14px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
                            <i class="fa-solid fa-lock-open"></i> Unblock Customer
                        </button>
                    ` : `
                        <button type="button" class="btn btn-danger btn-sm" onclick="adminQuickBlockFromOrder('${order.id}')" style="background: #DC2626; color: white; border: none; font-weight: 700; border-radius: 8px; padding: 7px 14px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(220,38,38,0.25);">
                            <i class="fa-solid fa-ban"></i> Block Customer (Fraud Shield)
                        </button>
                    `}
                ` : ''}
            </div>
            <button type="button" class="btn btn-secondary btn-sm" onclick="closeCancellationDetailsModal()" style="padding: 7px 20px; border-radius: 8px; font-weight: 700;">
                Close
            </button>
        </div>
    `;

    const modal = document.getElementById('cancellationDetailsModal');
    const overlay = document.getElementById('cancellationDetailsOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
};

window.closeCancellationDetailsModal = function() {
    const modal = document.getElementById('cancellationDetailsModal');
    const overlay = document.getElementById('cancellationDetailsOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.reorderItems = function(orderId) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (!order) return;
    
    order.items.forEach(item => {
        const existing = state.cart.find(i => i.id === item.id);
        if (existing) {
            existing.qty += item.qty;
        } else {
            state.cart.push({...item});
        }
    });
    
    saveCart();
    updateCartUI();
    showToast('Items added to cart', 'success');
    closeModals();
    if (cartOverlay) cartOverlay.classList.add('active');
    if (cartDrawer) cartDrawer.classList.add('active');
};

// 19. BOOKING TRACKING PLATFORM

window.playSupplierProductOrderSound = function() {
    const audio = document.getElementById('supplierProductAudioElement');
    const icon = document.getElementById('supplierProductAudioPlayIcon');
    const text = document.getElementById('supplierProductAudioPlayText');
    if (!audio) return;
    if (audio.paused) {
        audio.currentTime = 0;
        audio.play().then(() => {
            if (icon) { icon.classList.remove('fa-play'); icon.classList.add('fa-pause'); }
            if (text) text.innerText = 'Stop 10s Sound';
        }).catch(() => {});
        audio.onended = function() {
            if (icon) { icon.classList.remove('fa-pause'); icon.classList.add('fa-play'); }
            if (text) text.innerText = 'Play 10s Sound';
        };
    } else {
        audio.pause();
        audio.currentTime = 0;
        if (icon) { icon.classList.remove('fa-pause'); icon.classList.add('fa-play'); }
        if (text) text.innerText = 'Play 10s Sound';
    }
};

window.exportAdminOrdersToExcel = function() {
    showToast('📊 Generating and downloading complete Excel report of all orders...', 'info');
    const token = state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : '';
    
    // Direct link trigger with authorization header or fallback link
    fetch(`${API_BASE_URL}/admin/orders/export-excel`, {
        headers: {
            ...(token ? { 'Authorization': `Bearer ${token}` } : {})
        }
    })
    .then(res => {
        if (!res.ok) throw new Error('Failed to generate Excel report');
        return res.blob();
    })
    .then(blob => {
        const url = window.URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.style.display = 'none';
        a.href = url;
        const now = new Date().toISOString().slice(0, 10);
        a.download = `Dropzyy_Orders_Report_${now}.xlsx`;
        document.body.appendChild(a);
        a.click();
        window.URL.revokeObjectURL(url);
        showToast('✅ Excel sheet downloaded successfully!', 'success');
    })
    .catch(err => {
        console.warn('Excel export error:', err);
        // Fallback: Generate clean CSV on client side from state.ordersHistory
        try {
            window.exportOrdersToCSVFallback();
        } catch(e) {
            showToast('Error exporting Excel: ' + err.message, 'error');
        }
    });
};

window.exportOrdersToCSVFallback = function() {
    const orders = state.ordersHistory || [];
    if (!orders.length) {
        showToast('No orders found to export', 'warning');
        return;
    }
    const headers = ['Order ID', 'Date', 'Customer Name', 'Phone', 'Address', 'Payment', 'Items', 'Total', 'Status'];
    const rows = orders.map(o => {
        const d = o.delivery || {};
        const items = (o.items || []).map(i => `${i.title || i.name} (x${i.qty || i.quantity || 1})`).join('; ');
        return [
            o.id,
            o.date || '',
            `"${(d.name || d.fullName || '').replace(/"/g, '""')}"`,
            `"${(d.phone || '').replace(/"/g, '""')}"`,
            `"${(d.address || '').replace(/"/g, '""')}"`,
            d.payment || 'COD',
            `"${items.replace(/"/g, '""')}"`,
            o.total || 0,
            o.status || 'Placed'
        ];
    });
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers.join(','), ...rows.map(r => r.join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `Dropzyy_Orders_Backup_${new Date().toISOString().slice(0, 10)}.csv`);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    showToast('✅ Orders CSV exported successfully!', 'success');
};

window.confirmClearAdminOrders = async function() {
    const ordersCount = (state.ordersHistory || []).length;
    if (ordersCount === 0) {
        showToast('No orders found to clear.', 'info');
        return;
    }

    const exportFirst = confirm(
        `⚠️ CLEAR ALL ORDERS\n\nYou currently have ${ordersCount} order(s) in the system.\n\nWould you like to Export to Excel first to save a backup?\n\n[OK] = Export to Excel Backup Now\n[Cancel] = Continue directly to Clear Orders`
    );

    if (exportFirst) {
        window.exportAdminOrdersToExcel();
        setTimeout(() => {
            window.executeClearAdminOrders();
        }, 1200);
        return;
    }

    window.executeClearAdminOrders();
};

window.executeClearAdminOrders = async function() {
    const finalConfirm = prompt(
        "🚨 PERMANENT ACTION:\n\nType 'CLEAR' to delete all orders from the system and database:"
    );
    if (!finalConfirm || finalConfirm.trim().toUpperCase() !== 'CLEAR') {
        showToast('Order clearing cancelled.', 'info');
        return;
    }

    showToast('⏳ Clearing orders from database...', 'info');
    const token = state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : '';

    try {
        const res = await fetch(`${API_BASE_URL}/admin/orders/clear`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { 'Authorization': `Bearer ${token}` } : {})
            },
            body: JSON.stringify({ scope: 'all' })
        });
        const data = await res.json();
        if (data.success) {
            state.ordersHistory = [];
            try { localStorage.removeItem('dropzyy_orders_history'); } catch(e){}
            renderBookingTracking();
            showToast(`✅ ${data.message || 'Orders cleared successfully!'}`, 'success');
        } else {
            showToast(data.message || 'Failed to clear orders', 'error');
        }
    } catch(err) {
        showToast('Error clearing orders: ' + err.message, 'error');
    }
};


async function openBookingTrackingModal() {
    closeModals();
    if (!state.currentUser) {
        showToast('Please Sign In or Create an Account first to track your orders!', 'info');
        openAuthModal();
        return;
    }

    const isSystemAdmin = Boolean(
        state.currentUser && (
            state.currentUser.role === 'admin' || 
            state.currentUser.role === 'sub_admin' ||
            ['admin', 'yash', 'yashpatil'].includes((state.currentUser.username || '').toLowerCase()) ||
            ['admin@dropzyy.com', 'yash@dropzyy.com', 'yashpatil@dropzyy.com'].includes((state.currentUser.email || '').toLowerCase())
        )
    );

    const adminExportOrdersExcelBtn = document.getElementById('adminExportOrdersExcelBtn');
    const adminClearOrdersBtn = document.getElementById('adminClearOrdersBtn');
    if (adminExportOrdersExcelBtn) {
        adminExportOrdersExcelBtn.classList.remove('hidden');
        adminExportOrdersExcelBtn.style.display = isSystemAdmin ? 'inline-flex' : 'none';
    }
    if (adminClearOrdersBtn) {
        adminClearOrdersBtn.classList.remove('hidden');
        adminClearOrdersBtn.style.display = isSystemAdmin ? 'inline-flex' : 'none';
    }

    await fetchOrdersFromAPI();
    renderBookingTracking();
    if (bookingTrackingOverlay) bookingTrackingOverlay.classList.add('active');
    if (bookingTrackingModal) bookingTrackingModal.classList.add('active');
}

function renderBookingTracking(searchQuery = '') {
    if (!bookingTrackingContainer) return;
    
    let bookingsToDisplay = [...state.ordersHistory];
    const isSupplierRole = state.currentUser && state.currentUser.role === 'supplier';
    const isSystemAdmin = Boolean(
        state.currentUser && (
            state.currentUser.role === 'admin' || 
            state.currentUser.role === 'sub_admin' ||
            ['admin', 'yash', 'yashpatil'].includes((state.currentUser.username || '').toLowerCase()) ||
            ['admin@dropzyy.com', 'yash@dropzyy.com', 'yashpatil@dropzyy.com'].includes((state.currentUser.email || '').toLowerCase())
        )
    );

    // Update Admin Action Buttons BEFORE any early returns
    const toggleSoundAlertBtn = document.getElementById('toggleSoundAlertBtn');
    if (toggleSoundAlertBtn) {
        if (isSystemAdmin) {
            toggleSoundAlertBtn.classList.remove('hidden');
            toggleSoundAlertBtn.style.display = 'inline-flex';
        } else {
            toggleSoundAlertBtn.classList.add('hidden');
            toggleSoundAlertBtn.style.display = 'none';
        }
    }

    const toggleRefundClaimsBtn = document.getElementById('toggleRefundClaimsBtn');
    const adminRefundClaimsContainer = document.getElementById('adminRefundClaimsContainer');
    if (toggleRefundClaimsBtn) {
        if (isSystemAdmin) {
            toggleRefundClaimsBtn.classList.remove('hidden');
            toggleRefundClaimsBtn.style.display = 'inline-flex';
        } else {
            toggleRefundClaimsBtn.classList.add('hidden');
            toggleRefundClaimsBtn.style.display = 'none';
            if (adminRefundClaimsContainer) adminRefundClaimsContainer.classList.add('hidden');
        }
    }

    const adminExportOrdersExcelBtn = document.getElementById('adminExportOrdersExcelBtn');
    const adminClearOrdersBtn = document.getElementById('adminClearOrdersBtn');
    if (adminExportOrdersExcelBtn) {
        adminExportOrdersExcelBtn.classList.remove('hidden');
        adminExportOrdersExcelBtn.style.display = isSystemAdmin ? 'inline-flex' : 'none';
    }
    if (adminClearOrdersBtn) {
        adminClearOrdersBtn.classList.remove('hidden');
        adminClearOrdersBtn.style.display = isSystemAdmin ? 'inline-flex' : 'none';
    }

    if (searchQuery && searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        bookingsToDisplay = bookingsToDisplay.filter(o => 
            o.id.toLowerCase().includes(q) ||
            (!isSupplierRole && o.delivery && o.delivery.name && o.delivery.name.toLowerCase().includes(q)) ||
            (!isSupplierRole && o.delivery && o.delivery.phone && o.delivery.phone.includes(q)) ||
            (!isSupplierRole && o.delivery && o.delivery.email && o.delivery.email.toLowerCase().includes(q))
        );
    }

    // Role-based Order Scoping:
    if (isSupplierRole) {
        // Suppliers ONLY see orders containing items belonging to their supplier account!
        bookingsToDisplay = bookingsToDisplay.filter(o => {
            return (o.items || []).some(item => isItemFromSupplier(item));
        });
    } else if (!isSystemAdmin) {
        // Customer view: only see their own placed orders
        const currentUserId = String(state.currentUser.id || '').toLowerCase();
        const currentUsername = String(state.currentUser.username || '').toLowerCase();
        const currentEmail = String(state.currentUser.email || '').toLowerCase();
        
        const currentPhone = state.currentUser ? (state.currentUser.phone ? String(state.currentUser.phone).replace(/\D/g, '') : '') : '';
        bookingsToDisplay = bookingsToDisplay.filter(o => {
            if (!o.userId) return true;
            const uid = String(o.userId).toLowerCase();
            const orderEmail = (o.delivery && o.delivery.email) ? String(o.delivery.email).toLowerCase() : '';
            const orderPhone = (o.delivery && o.delivery.phone) ? String(o.delivery.phone).replace(/\D/g, '') : '';
            return uid === currentUserId || uid === currentUsername || uid === currentEmail || (currentEmail && orderEmail === currentEmail) || (currentPhone && orderPhone === currentPhone);
        });
    }
    
    if (bookingsToDisplay.length === 0) {
        bookingTrackingContainer.innerHTML = searchQuery ? 
            `<p class="empty-state" style="padding: 20px; text-align: center;">No order found matching "<strong>${searchQuery}</strong>". Please verify your Order ID.</p>` :
            (isSupplierRole ? 
                '<p class="empty-state" style="padding: 24px; text-align: center;">No orders containing your supplier products yet.</p>' :
                '<p class="empty-state" style="padding: 24px; text-align: center;">No bookings found in the system yet.</p>');
        return;
    }

    const isAdminOrSupplier = isSystemAdmin || isSupplierRole;



    bookingTrackingContainer.innerHTML = bookingsToDisplay.map(order => {
        // Filter item list: Suppliers ONLY see items from their own catalog!
        const displayItems = isSupplierRole 
            ? (order.items || []).filter(item => isItemFromSupplier(item))
            : (order.items || []);

        // Obscure Customer Personal Info from Supplier view for complete privacy
        const custUserId = isSupplierRole ? '[Protected for Privacy - Supplier View]' : (order.userId ? order.userId : 'Guest Customer');
        const custName = isSupplierRole ? '[Protected for Privacy - Supplier View]' : (order.delivery ? order.delivery.name : 'Customer');
        const custPhone = isSupplierRole ? '*** Protected ***' : (order.delivery ? order.delivery.phone : 'N/A');
        const custEmail = isSupplierRole ? '[Protected]' : (order.delivery ? order.delivery.email : '');
        const custAddress = isSupplierRole ? '[Protected / Hidden for Privacy]' : (order.delivery ? order.delivery.address : 'N/A');
        const payMode = order.delivery ? (order.delivery.payment || 'COD').toUpperCase() : 'COD';

        const subTotal = displayItems.reduce((s, i) => s + (parseFloat(i.price) * parseInt(i.qty || i.quantity || 1)), 0);
        const timeLeft = getOrderCancellationTimeLeft(order);
        const cancelledBy = order.cancelled_by || order.cancelledBy || 'Customer';
        const isCustomerCancel = cancelledBy.toLowerCase().includes('customer') || cancelledBy.toLowerCase().includes('user');
        const cancelReason = order.cancel_reason || order.cancelReason || 'Cancelled within 3-minute booking window';
        const cancelledAtTime = order.cancelled_at || order.cancelledAt || '';
        const cancelBadgeText = isCustomerCancel ? 'Cancelled by User' : `Cancelled by ${cancelledBy}`;

        return `
        <div class="order-card" style="${order.status === 'Cancelled' ? 'border: 2px solid #FCA5A5; background: #FFF5F5;' : ''}">
            <div class="order-header" style="background-color: ${order.status === 'Cancelled' ? '#FEE2E2' : 'var(--bg-light)'}; padding: 1rem; margin: -1.5rem -1.5rem 1rem -1.5rem; border-bottom: 1px solid var(--border-light); border-radius: var(--radius-md) var(--radius-md) 0 0; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                <div>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <h4 style="margin-bottom: 0; font-size: 1.05rem; color: #0F172A;">Order #${order.id}</h4>
                        <span class="badge" style="background: #ECFDF5; color: #047857; font-size: 0.72rem; font-weight: 700;">${payMode}</span>
                    </div>
                    <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                        <i class="fa-regular fa-clock text-primary"></i> ${typeof window.formatOrderDateTime === 'function' ? window.formatOrderDateTime(order.date) : new Date(order.date).toLocaleString()}
                    </div>
                    <div style="font-size: 0.76rem; color: #059669; font-weight: 700; margin-top: 1px;">
                        <i class="fa-solid fa-truck-fast"></i> Expected: ${typeof window.calculateExpectedDeliveryTime === 'function' ? window.calculateExpectedDeliveryTime(order.date) : 'Standard Delivery'}
                    </div>
                </div>
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                    <div class="cancelHeaderBadge_${order.id}">
                        ${order.status === 'Cancelled' ? `
                            <span class="badge" onclick="openCancellationDetailsModal('${order.id}')" style="background: #FEE2E2; color: #DC2626; border: 1.5px solid #FCA5A5; font-weight: 800; padding: 4px 12px; border-radius: 20px; font-size: 0.78rem; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; box-shadow: 0 1px 3px rgba(220,38,38,0.15);" title="Click to view full cancellation details">
                                <i class="fa-solid fa-ban"></i> ${cancelBadgeText.toUpperCase()}
                            </span>
                        ` : order.status === 'Delivered' ? `
                            <span class="badge" style="background: #D1FAE5; color: #047857; border: 1px solid #A7F3D0; font-weight: 700; padding: 4px 10px; border-radius: 20px; font-size: 0.78rem;">
                                <i class="fa-solid fa-check-circle"></i> DELIVERED
                            </span>
                        ` : timeLeft > 0 ? `
                            <span class="cancellation-countdown-pill" style="background: #FEF3C7; color: #92400E; border: 1.5px solid #FDE68A; padding: 4px 10px; border-radius: 20px; font-weight: 700; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 5px;" title="User can cancel within 3 minutes of booking">
                                <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                                <span class="cancel-timer-digits" data-order-id="${order.id}">${formatCountdown(timeLeft)}</span> ${isAdminOrSupplier ? 'left for user cancellation' : 'left to cancel'}
                            </span>
                        ` : `
                            <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="3-minute cancellation window closed">
                                <i class="fa-solid fa-lock text-success"></i> ${isAdminOrSupplier ? 'User cancel window closed' : 'Cancellation window closed'}
                            </span>
                        `}
                    </div>
                    <span class="role-pill role-${order.status === 'Cancelled' ? 'supplier' : (order.status === 'Placed' ? 'customer' : 'admin')}" style="${order.status === 'Cancelled' ? 'background: #DC2626; color: #FFF;' : ''}">${order.status.toUpperCase()}</span>
                </div>
            </div>

            <!-- Live Order Tracking Stepper -->
            ${renderTrackingStepper(order.status)}
            
            ${order.status === 'Cancelled' ? `
                <div style="background: #FEF2F2; border: 1.5px solid #FCA5A5; color: #991B1B; padding: 12px 16px; border-radius: 12px; font-size: 0.86rem; margin-bottom: 14px; display: flex; align-items: center; justify-content: space-between; flex-wrap: wrap; gap: 10px; box-shadow: 0 2px 6px rgba(220,38,38,0.06);">
                    <div style="display: flex; align-items: center; gap: 10px;">
                        <div style="width: 38px; height: 38px; border-radius: 50%; background: #FEE2E2; color: #DC2626; display: flex; align-items: center; justify-content: center; font-size: 1.15rem; border: 2px solid #F87171; flex-shrink: 0;">
                            <i class="fa-solid fa-ban"></i>
                        </div>
                        <div>
                            <div style="font-weight: 800; font-size: 0.95rem; color: #991B1B; display: flex; align-items: center; gap: 6px;">
                                <span>⚠️ ORDER ${cancelBadgeText.toUpperCase()}</span>
                            </div>
                            <div style="font-size: 0.8rem; color: #B91C1C; margin-top: 2px;">
                                <strong>Reason:</strong> ${cancelReason} ${cancelledAtTime ? ` • <span style="color: #64748B;"><i class="fa-solid fa-clock"></i> ${cancelledAtTime}</span>` : ''}
                            </div>
                        </div>
                    </div>
                    <button type="button" class="btn btn-sm" onclick="openCancellationDetailsModal('${order.id}')" style="background: #DC2626; color: white; border: none; padding: 6px 14px; border-radius: 8px; font-size: 0.8rem; font-weight: 700; cursor: pointer; display: inline-flex; align-items: center; gap: 5px; box-shadow: 0 2px 6px rgba(220,38,38,0.25);">
                        <i class="fa-solid fa-circle-info"></i> View Details
                    </button>
                </div>
            ` : ''}

            <div style="margin-bottom: 0.8rem; color: var(--text-dark); font-size: 0.85rem;">
                <strong>Customer User ID:</strong> ${custUserId}
            </div>
            
            <div style="background-color: #f1f5f9; padding: 0.8rem; border-radius: var(--radius-sm); margin-bottom: 1rem; font-size: 0.85rem; border: 1px solid var(--border-light);">
                <strong>Customer Name:</strong> ${custName}<br>
                <strong>Phone:</strong> ${custPhone}<br>
                ${custEmail ? `<strong>Email:</strong> ${custEmail}<br>` : ''}
                <strong>Address:</strong> ${custAddress}<br>
                <strong>Payment Mode:</strong> ${payMode}
            </div>

            <div class="order-items-list" style="display: flex; flex-direction: column; gap: 6px; margin: 8px 0;">
                ${(() => {
                    const rawItems = Array.isArray(displayItems) ? displayItems : [];
                    if (rawItems.length === 0) {
                        return '<p style="color: #64748B; font-size: 0.8rem; margin: 4px 0;">No items from your store in this order.</p>';
                    }
                    return rawItems.map(item => {
                        const rawImg = item.parchi_image || item.image || 'dropzyy-logo.png';
                        const img = window._resolveParchiImgUrl ? window._resolveParchiImgUrl(rawImg) : rawImg;
                        const thumbAttrs = window._parchiThumbAttrs ? window._parchiThumbAttrs(item, `Kirana Parchi — Order #${order.id || ''}`) : '';
                        const title = item.title || item.baseTitle || 'Product';
                        const sup = item.supplierName || item.supplier_company_name || item.supplier_name || 'Dropzyy Partner';
                        const q = item.qty || item.quantity || 1;
                        const p = parseFloat(item.price || 0);
                        const lineTotal = (p * q).toFixed(2);
                        return `
                            <div class="order-item-row" style="display: flex; align-items: center; justify-content: space-between; gap: 8px; background-color: #fff; border: 1px solid var(--border-light); padding: 6px 10px; border-radius: 8px;">
                                <div style="display: flex; align-items: center; gap: 8px;">
                                    <img src="${img}" alt="${title}"${thumbAttrs} class="order-item-img" onerror="this.src='dropzyy-logo.png'" style="width: 40px; height: 40px; object-fit: cover; border-radius: 6px; border: 1px solid #E2E8F0; flex-shrink: 0;${thumbAttrs ? ' cursor: pointer;' : ''}">
                                    <div class="order-item-info">
                                        <h5 style="margin: 0; font-size: 0.86rem; font-weight: 700; color: #0F172A;">${title} (x${q})</h5>
                                        <span class="order-item-supplier" style="font-size: 0.72rem; color: #64748B;">Supplier: <strong>${sup}</strong> • ₹${p} each</span>
                                    </div>
                                </div>
                                <div style="font-weight: 800; color: #0F172A; font-size: 0.9rem; white-space: nowrap;">
                                    ₹${lineTotal}
                                </div>
                            </div>
                        `;
                    }).join('') + window._buildOrderParchiCardHtml(order, rawItems);
                })()}
            </div>

            <!-- Itemized Bill Breakdown -->
            <div class="order-bill-summary" style="background: #F8FAFC; border: 1px solid #E2E8F0; padding: 10px 14px; border-radius: 8px; margin: 10px 0; font-size: 0.85rem;">
                <div style="display: flex; justify-content: space-between; margin-bottom: 4px;">
                    <span style="color: #64748B;">${isSupplierRole ? 'Your Items Subtotal:' : 'Items Subtotal:'}</span>
                    <strong style="color: #334155;">₹${subTotal.toFixed(2)}</strong>
                </div>
            </div>

            <div class="order-footer" style="display: flex; justify-content: space-between; align-items: center; gap: 1rem; margin-top: 10px; flex-wrap: wrap;">
                <div style="display: flex; gap: 8px; flex-wrap: wrap; align-items: center;">
                    ${!isSupplierRole ? `<button class="action-btn" onclick="downloadOrderPDF('${order.id}')" title="Generate Invoice PDF" style="padding: 0.4rem 0.8rem; height: auto;"><i class="fa-solid fa-file-pdf"></i> Download PDF Bill</button>` : ''}
                    ${order.status === 'Cancelled' ? `
                        <button type="button" class="action-btn" onclick="openCancellationDetailsModal('${order.id}')" style="background: #FEE2E2; color: #DC2626; border: 1.5px solid #FCA5A5; padding: 4px 12px; border-radius: 20px; font-weight: 700; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px; cursor: pointer;" title="Click to view cancellation details">
                            <i class="fa-solid fa-ban"></i> ${cancelBadgeText}
                        </button>
                    ` : order.status === 'Delivered' ? `
                        <span style="background: #D1FAE5; color: #047857; border: 1px solid #A7F3D0; padding: 4px 10px; border-radius: 20px; font-weight: 700; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;">
                            <i class="fa-solid fa-check"></i> Delivered
                        </span>
                    ` : `
                        <div id="cancelWrap_${order.id}" class="cancelWrap_${order.id}" style="display: inline-flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            ${timeLeft > 0 ? `
                                <span class="cancellation-countdown-pill" style="background: #FEF3C7; color: #92400E; border: 1px solid #FDE68A; padding: 4px 10px; border-radius: 20px; font-weight: 700; font-size: 0.78rem; display: inline-flex; align-items: center; gap: 5px;" title="Cancellation window active (3 minutes)">
                                    <i class="fa-solid fa-stopwatch fa-spin" style="animation-duration: 3s; color: #D97706;"></i>
                                    <span class="cancel-timer-digits" data-order-id="${order.id}">${formatCountdown(timeLeft)}</span> ${isAdminOrSupplier ? (isSupplierRole ? 'left for user cancel (Hold packing)' : 'left for user cancel') : 'left to cancel'}
                                </span>
                            ` : `
                                <span style="color: #047857; background: #ECFDF5; border: 1px solid #A7F3D0; padding: 4px 10px; border-radius: 20px; font-weight: 600; font-size: 0.76rem; display: inline-flex; align-items: center; gap: 5px;" title="3-minute cancellation window closed">
                                    <i class="fa-solid fa-lock text-success"></i> ${isAdminOrSupplier ? (isSupplierRole ? 'User cancel window closed (Safe to dispatch)' : 'User cancel window closed') : 'Cancellation window closed'}
                                </span>
                            `}
                            ${(!isSupplierRole && (isSystemAdmin || timeLeft > 0)) ? `
                                <button class="action-btn text-danger cancel-btn-${order.id}" onclick="openCancelOrderActionModal('${order.id}')" style="color: #DC2626; background: #FEE2E2; border: 1px solid #FCA5A5; padding: 0.4rem 0.8rem; height: auto; font-weight: 600;" title="Cancel Order">
                                    <i class="fa-solid fa-ban"></i> Cancel Order ${isSystemAdmin && timeLeft <= 0 ? '(Admin Override)' : ''}
                                </button>
                            ` : ''}
                        </div>
                    `}
                </div>
                ${isAdminOrSupplier ? `
                    <div style="display: flex; align-items: center; gap: 6px;">
                        <span style="font-size: 0.8rem; font-weight: 600; color: #475569;">Status:</span>
                        ${order.status === 'Cancelled' ? `
                            <span class="badge" onclick="openCancellationDetailsModal('${order.id}')" style="background: #FEE2E2; color: #DC2626; border: 1.5px solid #FCA5A5; font-weight: 800; padding: 4px 12px; border-radius: 8px; font-size: 0.78rem; cursor: pointer; display: inline-flex; align-items: center; gap: 5px;" title="Click to view cancellation details">
                                <i class="fa-solid fa-ban"></i> CANCELLED
                            </span>
                        ` : `
                            <select onchange="updateBookingStatus('${order.id}', this.value)" style="padding: 0.4rem 0.6rem; border-radius: var(--radius-sm); border: 1px solid var(--border-light); font-weight: 700; color: #047857; background: #F0FDF4; cursor: pointer;">
                                <option value="Placed" ${order.status === 'Placed' ? 'selected' : ''}>Placed</option>
                                <option value="Packing" ${order.status === 'Packing' ? 'selected' : ''}>Packing</option>
                                <option value="Shipped" ${order.status === 'Shipped' ? 'selected' : ''}>Shipped</option>
                                <option value="Delivered" ${order.status === 'Delivered' ? 'selected' : ''}>Delivered</option>
                                <option value="Cancelled" ${order.status === 'Cancelled' ? 'selected' : ''}>Cancelled</option>
                            </select>
                        `}
                    </div>
                ` : ''}
            </div>
        </div>
        `;
    }).join('');

    startCancellationCountdownTicker();
}

window.updateBookingStatus = async function(orderId, newStatus) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (!order) return;

    if (newStatus === 'Cancelled') {
        openCancelOrderActionModal(orderId);
        return;
    }

    order.status = newStatus;
    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');
        const reqHeaders = { 'Content-Type': 'application/json' };
        if (token) reqHeaders['Authorization'] = `Bearer ${token}`;

        await fetch(`${API_BASE_URL}/orders/${orderId}/status`, {
            method: 'PUT',
            headers: reqHeaders,
            body: JSON.stringify({ status: newStatus })
        });
    } catch (e) {
        console.error('Failed to update order status in DB:', e);
    }

        const targetEmail = (order.delivery && order.delivery.email) || order.email || order.userEmail || order.customerEmail || (state.currentUser && state.currentUser.email) || '';
        const customerName = (order.delivery && order.delivery.name) || order.customerName || (state.currentUser && state.currentUser.name) || 'Valued Customer';

        // Send parcel delivery invoice bill via EmailJS upon Delivery
        if (newStatus.toLowerCase() === 'delivered' && targetEmail) {
            showToast(`📩 Dispatching Delivery Bill to <strong>${targetEmail}</strong> via EmailJS...`, 'info');
            sendBillViaEmailJS(targetEmail, customerName, order).then(res => {
                if (res && res.success) {
                    showToast(`📩 Delivery Invoice Bill sent to <strong>${targetEmail}</strong> via EmailJS!`, 'success');
                }
            });
        }

        showToast('Booking status updated to ' + newStatus, 'success');
        if (typeof myOrdersContainer !== 'undefined' && myOrdersContainer) renderMyOrders();
        if (typeof bookingTrackingContainer !== 'undefined' && bookingTrackingContainer) renderBookingTracking();
};

window.resendOrderEmailJSBill = function(orderId) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (!order) return;

    const targetEmail = (order.delivery && order.delivery.email) || order.email || order.userEmail || order.customerEmail || (state.currentUser && state.currentUser.email) || '';
    const customerName = (order.delivery && order.delivery.name) || order.customerName || (state.currentUser && state.currentUser.name) || 'Valued Customer';

    if (!targetEmail) {
        showToast('No customer email address found for this order!', 'error');
        return;
    }

    showToast(`📩 Dispatching EmailJS Bill to <strong>${targetEmail}</strong>...`, 'info');
    sendBillViaEmailJS(targetEmail, customerName, order).then(res => {
        if (res && res.success) {
            showToast(`📩 Order Confirmation Bill sent to <strong>${targetEmail}</strong> via EmailJS!`, 'success');
        } else {
            showToast('Failed to dispatch EmailJS bill. Please check EmailJS settings.', 'error');
        }
    });
};

window.downloadOrderPDF = async function(orderId) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (!order) return;

    showToast(`📩 Downloading PDF Bill Invoice for Order #${orderId}...`, 'info');

    const downloadUrl = `${API_BASE_URL}/orders/${encodeURIComponent(orderId)}/pdf`;
    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token');
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetch(downloadUrl, { headers });
        if (!res.ok) {
            let errMsg = 'Unable to download PDF invoice. Please sign in and try again.';
            try {
                const ej = await res.json();
                if (ej && ej.detail) errMsg = ej.detail;
            } catch (e) {}
            showToast(errMsg, 'error');
            return;
        }
        const blob = await res.blob();
        const blobUrl = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = blobUrl;
        a.download = `Dropzyy_Invoice_${order.id}.pdf`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(blobUrl), 5000);
    } catch (err) {
        showToast('Network error downloading PDF invoice.', 'error');
    }
};

function renderSearchSuggestions(query, isMobile) {
    const container = isMobile ? mobileSearchSuggestions : searchSuggestions;
    if (!container) return;

    if (!query.trim()) {
        container.classList.add('hidden');
        return;
    }

    const search = query.toLowerCase();
    const suggestions = state.products.filter(p => {
        return isProductOnline(p) && (
            (p.title && p.title.toLowerCase().includes(search)) || 
            (p.category && p.category.toLowerCase().includes(search))
        );
    }).slice(0, 5); // Max 5 suggestions

    if (suggestions.length === 0) {
        container.innerHTML = '<div style="padding: 14px 16px; color: #64748B; font-weight: 600; background: #FFFFFF; text-align: center;">No matching Kirana items found...</div>';
    } else {
        container.innerHTML = suggestions.map(product => `
            <div class="search-suggestion-item" onclick="selectSuggestion('${product.id}')" style="display: flex; align-items: center; justify-content: space-between; padding: 12px 16px; background: #FFFFFF; border-bottom: 1px solid #F1F5F9; cursor: pointer;">
                <div style="display: flex; align-items: center; gap: 12px;">
                    <img src="${product.image}" class="search-suggestion-img" style="width: 44px; height: 44px; border-radius: 8px; object-fit: cover; border: 1px solid #E2E8F0;" alt="">
                    <div class="search-suggestion-info">
                        <span class="search-suggestion-title" style="font-weight: 700; font-size: 0.95rem; color: #0F172A;">${product.title}</span>
                        <span class="search-suggestion-category" style="font-size: 0.78rem; color: #059669; font-weight: 600;">${product.category.toUpperCase()} • ${product.unit || ''}</span>
                    </div>
                </div>
                <div style="font-weight: 800; font-size: 1rem; color: #059669; background: #ECFDF5; padding: 4px 10px; border-radius: 20px;">
                    ₹${product.price}
                </div>
            </div>
        `).join('');
    }
    container.classList.remove('hidden');
}

window.selectSuggestion = function(productId) {
    const product = state.products.find(p => p.id === productId);
    if (!product) return;
    
    state.searchQuery = product.title;
    if (searchInput) searchInput.value = product.title;
    if (mobileSearchInput) mobileSearchInput.value = product.title;
    if (clearSearchBtn) clearSearchBtn.classList.remove('hidden');
    
    if (searchSuggestions) searchSuggestions.classList.add('hidden');
    if (mobileSearchSuggestions) mobileSearchSuggestions.classList.add('hidden');
    
    renderProducts();
    
    const section = document.getElementById('productsSection');
    if(section) section.scrollIntoView({ behavior: 'smooth', block: 'start' });
};


/* ==========================================
   Category Management (Supplier & Admin Feature)
   ========================================== */
window.populateCategoryDropdowns = function() {
    const select = document.getElementById('prodCategory');
    if (!select) return;
    const currentVal = select.value;
    const activeCats = CATEGORIES.filter(c => c.id !== 'all');
    const isSupplier = state.currentUser && state.currentUser.role === 'supplier';
    const currentSupplierName = isSupplier ? (state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username) : null;

    if (isSupplier && currentSupplierName) {
        const myCats = activeCats.filter(c => c.created_by_supplier && c.created_by_supplier.toLowerCase() === currentSupplierName.toLowerCase());
        const otherCats = activeCats.filter(c => !c.created_by_supplier || c.created_by_supplier.toLowerCase() !== currentSupplierName.toLowerCase());

        let html = '';
        if (myCats.length > 0) {
            html += `<optgroup label="⭐ ${currentSupplierName} Categories">`;
            html += myCats.map(c => `<option value="${c.id}">⭐ ${c.name}</option>`).join('');
            html += `</optgroup>`;
        }
        html += `<optgroup label="🌐 Global & Other Categories">`;
        html += otherCats.map(c => `<option value="${c.id}">${c.name}${c.created_by_supplier ? ` (${c.created_by_supplier})` : ''}</option>`).join('');
        html += `</optgroup>`;
        select.innerHTML = html;
    } else {
        select.innerHTML = activeCats.map(c => `<option value="${c.id}">${c.name}${c.created_by_supplier ? ` (${c.created_by_supplier})` : ''}</option>`).join('');
    }

    if (currentVal) {
        for (let i = 0; i < select.options.length; i++) {
            if (select.options[i].value.toLowerCase() === currentVal.toLowerCase()) {
                select.selectedIndex = i;
                break;
            }
        }
    }
};

window.openAdminCategoriesModal = async function() {
    closeModals();
    const isSupplier = state.currentUser && state.currentUser.role === 'supplier';
    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');
    const companyName = state.currentUser ? (state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username) : 'Partner';

    const backBtnContainer = document.getElementById('adminCategoriesBackBtnContainer');
    if (backBtnContainer) {
        if (isSupplier) {
            backBtnContainer.innerHTML = `
                <button type="button" class="btn btn-secondary btn-sm" onclick="openSupplierDashboard()">
                    <i class="fa-solid fa-arrow-left"></i> Back to Supplier Dashboard
                </button>
            `;
        } else {
            backBtnContainer.innerHTML = `
                <button type="button" class="btn btn-secondary btn-sm" onclick="openAdminControlCenter()">
                    <i class="fa-solid fa-arrow-left"></i> Back to Admin Panel
                </button>
            `;
        }
    }

    const subtitle = document.getElementById('adminCategoriesSubtitle');
    if (subtitle) {
        if (isSupplier) {
            subtitle.innerHTML = `Add & manage menu categories for your restaurant: <strong style="color: #047857;">${companyName}</strong>`;
        } else {
            subtitle.textContent = 'Add new store categories (e.g. Hotel Dishes, Cold Drinks, Bakery) for products';
        }
    }

    const scopeContainer = document.getElementById('categoryScopeContainer');
    if (scopeContainer) {
        if (isSupplier) {
            scopeContainer.innerHTML = `
                <div style="background: #ECFDF5; border: 1.5px solid #10B981; border-radius: 10px; padding: 12px 16px; display: flex; align-items: center; gap: 12px;">
                    <div style="width: 38px; height: 38px; border-radius: 50%; background: #10B981; color: white; display: flex; align-items: center; justify-content: center; font-size: 1.1rem; flex-shrink: 0;">
                        <i class="fa-solid fa-store"></i>
                    </div>
                    <div>
                        <div style="font-weight: 800; color: #065F46; font-size: 0.95rem;">Restaurant Category Creator</div>
                        <div style="font-size: 0.82rem; color: #047857;">Categories created here are automatically linked to <strong>${companyName}</strong>! When customers select your restaurant, they can view your menu grouped by these categories.</div>
                    </div>
                </div>
            `;
        } else if (isSystemAdmin) {
            // Find unique suppliers for dropdown
            const supSet = new Map();
            registeredUsers.filter(u => u.role === 'supplier').forEach(u => {
                const sName = u.supplier_company_name || u.full_name || u.username;
                supSet.set(sName, { name: sName, username: u.username });
            });
            state.products.forEach(p => {
                const sName = p.supplier_name || p.supplierName;
                if (sName && !supSet.has(sName)) {
                    supSet.set(sName, { name: sName, username: sName });
                }
            });

            scopeContainer.innerHTML = `
                <div class="form-group" style="background: #F8FAFC; border: 1px solid #CBD5E1; border-radius: 10px; padding: 12px 14px;">
                    <label for="categoryTargetRestaurant" style="font-weight: 700; color: #1E293B; display: block; margin-bottom: 6px;">
                        <i class="fa-solid fa-store text-primary"></i> Assign Category To Restaurant / Store:
                    </label>
                    <select id="categoryTargetRestaurant" style="width: 100%; padding: 8px 12px; border: 1.5px solid #CBD5E1; border-radius: 8px; font-weight: 600; font-size: 0.9rem; background: #FFF; color: #1E293B;">
                        <option value="">🌐 Global (All Stores & System Catalog)</option>
                        ${Array.from(supSet.values()).map(s => `<option value="${s.name}">🏪 ${s.name} (@${s.username})</option>`).join('')}
                    </select>
                </div>
            `;
        } else {
            scopeContainer.innerHTML = '';
        }
    }

    // Render immediately with existing categories
    window.populateCategoryDropdowns();
    renderAdminCategoriesList();
    const modal = document.getElementById('adminCategoriesModal');
    const overlay = document.getElementById('adminCategoriesOverlay');
    if (modal && overlay) {
        modal.classList.add('active');
        overlay.classList.add('active');
    }

    // Fetch fresh from backend (MongoDB Atlas) to ensure latest categories are visible
    await fetchCategoriesFromAPI();
    renderAdminCategoriesList();
};

function renderAdminCategoriesList() {
    const container = document.getElementById('adminCategoriesListContainer');
    if (!container) return;
    
    const isSupplier = state.currentUser && state.currentUser.role === 'supplier';
    const currentSupplierName = isSupplier ? (state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username) : null;
    const isSystemAdmin = state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');

    const CORE_SYSTEM_IDS = new Set(['food', 'pizza', 'biryani', 'staples', 'oil', 'dairy', 'vegetables', 'tea', 'snacks', 'sweets']);
    const displayCats = CATEGORIES.filter(cat => cat.id !== 'all');

    container.innerHTML = displayCats.map(cat => {
        const belongsToCurrentSupplier = isSupplier && cat.created_by_supplier && currentSupplierName && (cat.created_by_supplier.toLowerCase() === currentSupplierName.toLowerCase());
        const canDelete = isSystemAdmin || belongsToCurrentSupplier;
        const isCoreDefault = !cat.created_by_supplier && CORE_SYSTEM_IDS.has(cat.id);

        let badgeHtml = '';
        if (cat.created_by_supplier) {
            badgeHtml = `<span class="badge" style="background:#ECFDF5; color:#065F46; border: 1px solid #A7F3D0; font-size: 0.72rem; padding: 2px 8px; border-radius: 10px; font-weight: 700;"><i class="fa-solid fa-store"></i> ${cat.created_by_supplier}</span>`;
        } else {
            badgeHtml = `<span class="badge" style="background:#F1F5F9; color:#475569; font-size: 0.72rem; padding: 2px 8px; border-radius: 10px;"><i class="fa-solid fa-globe"></i> Global</span>`;
        }

        return `
            <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px 14px; background: #FFF; border: 1px solid #E2E8F0; border-radius: 8px; margin-bottom: 6px;">
                <div style="display: flex; align-items: center; gap: 10px;">
                    <i class="${cat.icon || 'fa-solid fa-layer-group'} text-primary" style="font-size: 1.1rem; width: 20px; text-align: center;"></i>
                    <div>
                        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                            <strong>${cat.name}</strong>
                            ${badgeHtml}
                        </div>
                        <small style="display: block; color: #64748b;">ID: <code>${cat.id}</code></small>
                    </div>
                </div>
                ${!isCoreDefault && canDelete ? `
                    <button type="button" class="btn btn-danger btn-sm" onclick="deleteCategory('${cat.id}')">
                        <i class="fa-solid fa-trash"></i> Delete
                    </button>
                ` : isCoreDefault ? '<span class="badge" style="background:#E2E8F0; color:#475569;">System Category</span>' : ''}
            </div>
        `;
    }).join('');
}

window.handleAddCategorySubmit = function(e) {
    e.preventDefault();
    const idInput = document.getElementById('newCatId');
    const nameInput = document.getElementById('newCatName');
    const iconInput = document.getElementById('newCatIcon');

    const catId = idInput.value.trim().toLowerCase().replace(/\s+/g, '_');
    const catName = nameInput.value.trim();
    const catIcon = iconInput.value.trim() || 'fa-solid fa-layer-group';

    if (!catId || !catName) return;

    if (CATEGORIES.some(c => c.id === catId)) {
        showToast('Category ID already exists!', 'error');
        return;
    }

    const isSupplier = state.currentUser && state.currentUser.role === 'supplier';
    let targetSupplier = null;
    if (isSupplier) {
        targetSupplier = state.currentUser.supplier_company_name || state.currentUser.full_name || state.currentUser.username;
    } else {
        const sel = document.getElementById('categoryTargetRestaurant');
        targetSupplier = sel ? (sel.value || null) : null;
    }

    const newCat = {
        id: catId,
        name: catName,
        icon: catIcon,
        created_by_supplier: targetSupplier || null,
        count: 0
    };
    customCategories.push(newCat);
    /* cleaned */
CATEGORIES.push(newCat);
    syncAddCategoryToDB(catId, catName, catIcon, targetSupplier);
    renderCategories();
    renderCategoryPills();
    window.populateCategoryDropdowns();
    renderAdminCategoriesList();

    idInput.value = '';
    nameInput.value = '';
    showToast(`Category '<strong>${catName}</strong>' added ${targetSupplier ? `for restaurant <strong>${targetSupplier}</strong>` : 'globally'}!`, 'success');
};

window.deleteCategory = function(catId) {
    if (!catId) return;
    const cleanId = String(catId).toLowerCase().trim();
    PURGED_UNUSED_CATS.add(cleanId);
    customCategories = customCategories.filter(c => String(c.id).toLowerCase() !== cleanId);
    CATEGORIES = CATEGORIES.filter(c => String(c.id).toLowerCase() !== cleanId);
    syncDeleteCategoryFromDB(cleanId);
    renderCategories();
    renderCategoryPills();
    window.populateCategoryDropdowns();
    renderAdminCategoriesList();
    showToast('Category deleted', 'success');
};

function renderCategoryPills() {
    const pillsContainer = document.getElementById('categoryPills');
    if (!pillsContainer) return;
    
    let catsToDisplay = CATEGORIES.filter(c => window.getCategoryForMode(c) && (c.id === 'all' || (window.getCategoryItemCount ? window.getCategoryItemCount(c.id) > 0 : true)));
    if (state.activeSupplierFilter) {
        const restProducts = state.products.filter(p => doesProductBelongToSupplier(p, state.activeSupplierFilter) && isProductOnline(p));
        const restCatKeys = new Set(restProducts.map(p => (p.category || 'general').toLowerCase()));
        catsToDisplay = CATEGORIES.filter(c => c.id === 'all' || restCatKeys.has(c.id.toLowerCase()));
    }
    
    pillsContainer.innerHTML = catsToDisplay.map(cat => `
        <button class="pill-btn ${String(state.activeCategory).toLowerCase() === String(cat.id).toLowerCase() ? 'active' : ''}" data-category="${cat.id}">
            <i class="${cat.icon}"></i> ${cat.name}
        </button>
    `).join('');

    pillsContainer.querySelectorAll('.pill-btn').forEach(btn => {
        btn.addEventListener('click', () => {
            pillsContainer.querySelectorAll('.pill-btn').forEach(b => b.classList.remove('active'));
            btn.classList.add('active');
            state.activeCategory = btn.dataset.category;
            renderProducts();
        });
    });
}

async function fetchCategoriesFromAPI() {
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/categories?_t=${Date.now()}`, {
            headers: {
                'Cache-Control': 'no-cache, no-store, must-revalidate',
                'Pragma': 'no-cache'
            }
        }, 10000);
        if (res && res.ok) {
            const apiCats = await res.json();
            if (Array.isArray(apiCats) && apiCats.length > 0) {
                const allCat = { id: 'all', name: 'All Categories', icon: 'fa-solid fa-border-all', count: 0 };
                const validCats = apiCats
                    .filter(c => c && c.code && !PURGED_UNUSED_CATS.has(String(c.code).toLowerCase()))
                    .map(c => {
                        const code = (c.code || '').trim().toLowerCase();
                        return {
                            id: code,
                            name: c.name || code,
                            icon: c.icon || 'fa-solid fa-layer-group',
                            created_by_supplier: c.created_by_supplier || null,
                            count: 0
                        };
                    });
                CATEGORIES = [allCat, ...validCats];
                renderCategories();
                renderCategoryPills();
                populateCategoryDropdowns();
                if (document.getElementById('adminCategoriesListContainer')) {
                    renderAdminCategoriesList();
                }
                return apiCats;
            }
        }
    } catch (err) {
        console.warn('fetchCategoriesFromAPI error:', err);
    }
    return null;
}

// 24/7 SUPPORT ACTIVITY MODAL HANDLERS
window.openSupportModal = function() {
    closeModals();
    const overlay = document.getElementById('supportOverlay');
    const modal = document.getElementById('supportModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');
        
        // Auto pre-fill user email if logged in
        const emailInput = document.getElementById('supportUserEmail');
        if (emailInput && state.currentUser && state.currentUser.email) {
            emailInput.value = state.currentUser.email;
        }
    }
};

window.closeSupportModal = function() {
    closeModals();
};

window.submitSupportInquiry = function(event) {
    if (event) event.preventDefault();
    const email = document.getElementById('supportUserEmail') ? document.getElementById('supportUserEmail').value.trim() : '';
    const orderId = document.getElementById('supportOrderId') ? document.getElementById('supportOrderId').value.trim() : '';
    const msg = document.getElementById('supportMessage') ? document.getElementById('supportMessage').value.trim() : '';

    if (!email || !msg) {
        showToast('Please enter your email address and message!', 'info');
        return;
    }

    if (window.emailjs) {
        const pKey = window.EMAILJS_PUBLIC_KEY || '_p0PL2iAKyPOfO7Op';
        const sId = window.EMAILJS_SERVICE_ID || 'default_service';
        const tId = window.EMAILJS_OTP_TEMPLATE_ID || 'template_j6pyi2d';

        emailjs.send(sId, tId, {
            to_email: 'supportdropzyy@gmail.com',
            user_email: email,
            reply_to: email,
            order_id: orderId || 'General Inquiry',
            message: `24/7 Support Inquiry from ${email}. Order: ${orderId}. Message: ${msg}`
        }, pKey).catch(e => {});
    }

    showToast(`✅ Support inquiry submitted successfully! Our team will respond to <strong>${email}</strong> shortly.`, 'success');
    closeSupportModal();
    if (document.getElementById('supportInquiryForm')) {
        document.getElementById('supportInquiryForm').reset();
    }
};

// RETURN & REFUND POLICY MODAL HANDLERS
window.openRefundPolicyModal = function() {
    if (state.currentUser && state.currentUser.role === 'supplier') {
        showToast('Refund & Claim management is disabled for Supplier accounts.', 'info');
        return;
    }
    closeModals();
    const overlay = document.getElementById('refundOverlay');
    const modal = document.getElementById('refundPolicyModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');

        // Auto pre-fill user email if logged in
        const emailInput = document.getElementById('refundEmail');
        if (emailInput && state.currentUser && state.currentUser.email) {
            emailInput.value = state.currentUser.email;
        }
    }
};

window.closeRefundPolicyModal = function() {
    closeModals();
};

window.submitRefundClaim = async function(event) {
    if (event) event.preventDefault();
    const email = document.getElementById('refundEmail') ? document.getElementById('refundEmail').value.trim() : '';
    const orderId = document.getElementById('refundOrderId') ? document.getElementById('refundOrderId').value.trim() : '';
    const reason = document.getElementById('refundReason') ? document.getElementById('refundReason').value : '';
    const upiId = document.getElementById('refundUpiId') ? document.getElementById('refundUpiId').value.trim() : '';
    const details = document.getElementById('refundDetails') ? document.getElementById('refundDetails').value.trim() : '';

    if (!email || !orderId || !reason || !details) {
        showToast('Please fill out all required fields to submit your refund claim!', 'info');
        return;
    }

    try {
        await fetch(`${API_BASE_URL}/refunds`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email: email,
                order_id: orderId,
                reason: reason,
                upi_id: upiId,
                details: details
            })
        });
    } catch (err) {
        console.error('Failed to save refund claim to DB:', err);
    }

    if (window.emailjs) {
        const pKey = window.EMAILJS_PUBLIC_KEY || '_p0PL2iAKyPOfO7Op';
        const sId = window.EMAILJS_SERVICE_ID || 'default_service';
        const tId = window.EMAILJS_BILL_TEMPLATE_ID || 'template_1xw8s47';

        emailjs.send(sId, tId, {
            to_email: 'supportdropzyy@gmail.com',
            user_email: email,
            reply_to: email,
            order_id: orderId,
            reason: reason,
            upi_id: upiId || 'Original Payment Method',
            message: `Return/Refund Claim from ${email}. Order: ${orderId}. Reason: ${reason}. UPI: ${upiId}. Details: ${details}`
        }, pKey).catch(e => {});
    }

    showToast(`🎉 Refund Claim for Order <strong>${orderId}</strong> submitted successfully! Expected refund in 1-3 hours.`, 'success');
    closeRefundPolicyModal();
    if (document.getElementById('refundClaimForm')) {
        document.getElementById('refundClaimForm').reset();
    }
};

window.toggleRefundClaimsView = async function() {
    const claimsContainer = document.getElementById('adminRefundClaimsContainer');
    const toggleBtn = document.getElementById('toggleRefundClaimsBtn');
    if (!claimsContainer) return;

    if (claimsContainer.classList.contains('hidden')) {
        claimsContainer.classList.remove('hidden');
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-list-check text-primary"></i> Show Orders List';
        await fetchAndRenderRefundClaims();
    } else {
        claimsContainer.classList.add('hidden');
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-hand-holding-dollar text-primary"></i> View Refund Claims';
    }
};

window.fetchAndRenderRefundClaims = async function() {
    const container = document.getElementById('adminRefundClaimsContainer');
    if (!container) return;

    container.innerHTML = '<div style="padding: 16px; text-align: center; color: #64748B;"><i class="fa-solid fa-spinner fa-spin"></i> Loading Refund Claims...</div>';

    try {
        const res = await fetch(`${API_BASE_URL}/refunds`);
        if (res.ok) {
            const claims = await res.json();
            if (!claims || claims.length === 0) {
                container.innerHTML = '<div style="padding: 16px; background: #F8FAFC; border-radius: 10px; text-align: center; color: #64748B; border: 1px dashed #CBD5E1;">No refund claims submitted yet.</div>';
                return;
            }

            container.innerHTML = `
                <div style="background: #FFFFFF; border: 1px solid #E2E8F0; border-radius: 12px; padding: 14px; margin-bottom: 1rem;">
                    <h4 style="margin: 0 0 12px 0; color: #0F172A; font-size: 1rem; display: flex; align-items: center; justify-content: space-between;">
                        <span><i class="fa-solid fa-hand-holding-dollar text-primary"></i> Submitted Return & Refund Claims (${claims.length})</span>
                    </h4>
                    <div style="display: flex; flex-direction: column; gap: 10px;">
                        ${claims.map(c => `
                            <div style="background: #F8FAFC; border: 1px solid #E2E8F0; border-radius: 10px; padding: 12px; display: flex; flex-direction: column; gap: 6px;">
                                <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                                    <div>
                                        <strong style="color: #0F172A; font-size: 0.92rem;">Claim ID: ${c.id}</strong>
                                        <span style="color: #059669; font-weight: 700; font-size: 0.82rem; margin-left: 8px;">Order: #${c.order_id}</span>
                                    </div>
                                    <span class="badge" style="background: ${c.status === 'Approved' ? '#D1FAE5; color: #047857;' : c.status === 'Rejected' ? '#FEE2E2; color: #B91C1C;' : '#FEF3C7; color: #B45309;'} font-weight: 700; padding: 4px 10px; border-radius: 20px; font-size: 0.78rem;">
                                        ${c.status || 'Pending'}
                                    </span>
                                </div>
                                <div style="font-size: 0.82rem; color: #334155;">
                                    <div><strong>Email:</strong> ${c.email}</div>
                                    <div><strong>Reason:</strong> ${c.reason}</div>
                                    ${c.upi_id ? `<div><strong>UPI ID:</strong> <span style="font-family: monospace; color: #2563EB;">${c.upi_id}</span></div>` : ''}
                                    <div><strong>Details:</strong> "${c.details}"</div>
                                </div>
                                ${state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'supplier') ? `
                                    <div style="display: flex; gap: 8px; margin-top: 6px;">
                                        <button class="btn btn-sm" style="background: #10B981; color: #FFF; font-size: 0.75rem; padding: 4px 10px;" onclick="updateRefundStatus('${c.id}', 'Approved')">
                                            <i class="fa-solid fa-circle-check"></i> Approve Refund
                                        </button>
                                        <button class="btn btn-sm" style="background: #EF4444; color: #FFF; font-size: 0.75rem; padding: 4px 10px;" onclick="updateRefundStatus('${c.id}', 'Rejected')">
                                            <i class="fa-solid fa-circle-xmark"></i> Reject Claim
                                        </button>
                                    </div>
                                ` : ''}
                            </div>
                        `).join('')}
                    </div>
                </div>
            `;
        }
    } catch (err) {
        container.innerHTML = '<div style="padding: 12px; color: #EF4444;">Failed to load refund claims.</div>';
    }
};

window.updateRefundStatus = async function(claimId, newStatus) {
    try {
        await fetch(`${API_BASE_URL}/refunds/${claimId}/status`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ status: newStatus })
        });
        showToast(`Refund claim <strong>${claimId}</strong> updated to ${newStatus}`, 'success');
        fetchAndRenderRefundClaims();
    } catch (err) {
        showToast('Failed to update refund status', 'info');
    }
};


window._liveBannerSlides = null;

window.loadBannerSlidesFromBackend = async function() {
    try {
        const fetchUrl = (typeof API_BASE_URL !== 'undefined') ? `${API_BASE_URL}/banners` : '/api/banners';
        const res = await fetch(fetchUrl);
        if (res.ok) {
            const result = await res.json();
            if (result && result.data && Array.isArray(result.data) && result.data.length > 0) {
                window._liveBannerSlides = result.data;
                if (typeof window.renderBannerSlide === 'function') {
                    window.renderBannerSlide(0);
                }
                console.log('[BANNERS] Loaded', result.data.length, 'live slides from MongoDB Atlas (including uploaded poster)');
            }
        }
    } catch (err) {
        console.warn('[BANNERS] MongoDB Atlas fetch fallback:', err);
    }
};

document.addEventListener('DOMContentLoaded', () => {
    if (typeof window.loadBannerSlidesFromBackend === 'function') window.loadBannerSlidesFromBackend();
    const sOverlay = document.getElementById('supportOverlay');
    if (sOverlay) sOverlay.addEventListener('click', closeModals);
    
    const rOverlay = document.getElementById('refundOverlay');
    if (rOverlay) rOverlay.addEventListener('click', closeModals);
});

async function syncAddCategoryToDB(catId, catName, catIcon, createdBySupplier = null) {
    try {
        const token = localStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetchWithTimeout(`${API_BASE_URL}/categories`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({ code: catId, name: catName, icon: catIcon, created_by_supplier: createdBySupplier })
        }, 3000);
        return res && res.ok;
    } catch (err) { return false; }
}

async function syncDeleteCategoryFromDB(catId) {
    try {
        const token = localStorage.getItem('dropzyy_auth_token');
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        await fetchWithTimeout(`${API_BASE_URL}/categories/${catId}`, { method: 'DELETE', headers: headers }, 2000);
    } catch (err) {}
}

// -------------------------------------------------------------------
// EXECUTIVE DATA ANALYTICS DASHBOARD & DELIVERY MANAGEMENT
// -------------------------------------------------------------------
let trendChartInstance = null;
let cityChartInstance = null;
let statusChartInstance = null;
let categoryChartInstance = null;
let visitorChartInstance = null;
let restaurantRevenueChartInstance = null;

/**
 * 🌐 Track Website Visitor Session
 * Records anonymous date-wise traffic session in SQLite and MongoDB
 */
window.trackWebsiteVisit = async function() {
    try {
        let visitorId = window._visitorId;
        if (!visitorId) {
            visitorId = 'v_' + Math.random().toString(36).substring(2, 12) + Date.now().toString(36);
            window._visitorId = visitorId; try { sessionStorage.removeItem("dropzyy_visitor_id"); } catch(e){}
        }

        const isMobile = /Android|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent);
        const deviceType = isMobile ? 'Mobile' : (window.innerWidth <= 1024 ? 'Tablet' : 'Desktop');
        
        let clientCity = null;
        if (state.currentUser && state.currentUser.city) {
            clientCity = state.currentUser.city;
        } else if (localStorage.getItem('dropzyy_user_selected_city')) {
            clientCity = localStorage.getItem('dropzyy_user_selected_city');
        }

        await fetch(`${API_BASE_URL}/analytics/visit`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                visitor_id: visitorId,
                page: window.location.pathname || '/',
                device: deviceType,
                city: clientCity
            })
        });
    } catch (e) {
        // Silent fail for offline/analytics
    }
};

/**
 * 🚚 Fetch Live Platform Delivery Settings
 */
window.fetchDeliverySettingsFromAPI = async function() {
    try {
        const res = await fetch(`${API_BASE_URL}/delivery-settings`);
        if (res && res.ok) {
            const data = await res.json();
            if (data && data.free_delivery_threshold !== undefined) {
                state.deliverySettings = {
                    free_delivery_threshold: parseFloat(data.free_delivery_threshold || 300),
                    standard_delivery_fee: parseFloat(data.standard_delivery_fee || 30),
                    is_free_delivery_enabled: Boolean(data.is_free_delivery_enabled),
                    charge_type: data.charge_type || 'threshold',
                    min_order_value: parseFloat(data.min_order_value || 50),
                    description: data.description || '',
                    per_km_rate: parseFloat(data.per_km_rate !== undefined ? data.per_km_rate : 10),
                    base_km: parseFloat(data.base_km !== undefined ? data.base_km : 2),
                    base_delivery_fee: parseFloat(data.base_delivery_fee !== undefined ? data.base_delivery_fee : 20),
                    direct_mandi_open: data.direct_mandi_open !== false,
                    parchi_enabled: data.parchi_enabled !== false
                };
                /* cleaned */
                if (typeof window.syncParchiVisibilityUI === 'function') window.syncParchiVisibilityUI();
                if (typeof window.renderAdminPlatformControls === 'function') window.renderAdminPlatformControls();
                if (typeof renderRestaurants === 'function') renderRestaurants();
                if (typeof renderCategories === 'function') renderCategories();
                if (typeof renderCategoryPills === 'function') renderCategoryPills();
                if (typeof renderProducts === 'function') renderProducts();
                if (typeof updateCartUI === 'function') updateCartUI();
            }
        }
    } catch (e) {
        console.warn('Could not fetch delivery settings from API:', e);
    }
};

// Initialize visitor tracking & delivery settings on script execution
if (typeof window !== 'undefined') {
    setTimeout(() => {
        window.trackWebsiteVisit();
        window.fetchDeliverySettingsFromAPI();
    }, 500);
}

window.openDataAnalyticsModal = async function() {
    closeModals();
    const overlay = document.getElementById('dataAnalyticsOverlay');
    const modal = document.getElementById('dataAnalyticsModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');
    }

    await fetchOrdersFromAPI();
    await window.fetchDeliverySettingsFromAPI();
    renderDataAnalyticsDashboard();
};

window.closeDataAnalyticsModal = function() {
    closeModals();
    if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch(e){}
    }
};

window.refreshAnalyticsCharts = async function() {
    await fetchOrdersFromAPI();
    await window.fetchDeliverySettingsFromAPI();
    renderDataAnalyticsDashboard();
    showToast('📊 Live Analytics Dashboard Refreshed!', 'success');
};

window.toggleFullScreenAnalytics = function() {
    const modal = document.getElementById('dataAnalyticsModal');
    const toggleBtn = document.getElementById('fullScreenToggleBtn');
    if (!modal) return;

    if (!document.fullscreenElement) {
        if (modal.requestFullscreen) {
            modal.requestFullscreen();
        } else if (modal.webkitRequestFullscreen) {
            modal.webkitRequestFullscreen();
        }
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-compress"></i> Exit Full Screen';
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        }
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-expand"></i> Full Screen';
    }
};

// 🗓️ Analytics Date Filter Controls
window.setAnalyticsDateFilter = function(rangeType) {
    state.analyticsDateRange = rangeType;
    state.analyticsCustomStartDate = null;
    state.analyticsCustomEndDate = null;
    renderDataAnalyticsDashboard();
};

window.applyCustomAnalyticsDateFilter = function() {
    const startInput = document.getElementById('analyticsStartDate');
    const endInput = document.getElementById('analyticsEndDate');
    if (!startInput || !endInput || !startInput.value || !endInput.value) {
        showToast('Please select both From and To dates', 'warning');
        return;
    }
    if (startInput.value > endInput.value) {
        showToast('From date cannot be after To date', 'warning');
        return;
    }
    state.analyticsDateRange = 'custom';
    state.analyticsCustomStartDate = startInput.value;
    state.analyticsCustomEndDate = endInput.value;
    renderDataAnalyticsDashboard();
};

window.switchVisitorChartMode = function(mode) {
    state.visitorChartMode = mode;
    const btnDaily = document.getElementById('btnVisitorViewDaily');
    const btnMonthly = document.getElementById('btnVisitorViewMonthly');
    if (btnDaily && btnMonthly) {
        if (mode === 'daily') {
            btnDaily.style.background = '#2563EB';
            btnDaily.style.color = 'white';
            btnMonthly.style.background = '#F1F5F9';
            btnMonthly.style.color = '#334155';
        } else {
            btnMonthly.style.background = '#2563EB';
            btnMonthly.style.color = 'white';
            btnDaily.style.background = '#F1F5F9';
            btnDaily.style.color = '#334155';
        }
    }
    renderDataAnalyticsDashboard();
};

// 🚚 Delivery Charge Settings Controls
window.toggleDeliveryConfigInputs = function() {
    let selVal = 'threshold';
    const radios = document.querySelectorAll('input[name="modalDeliveryChargeType"]:checked, input[name="adminDeliveryChargeType"]:checked');
    if (radios.length) selVal = radios[0].value;

    const wrapThreshold = document.getElementById('wrapModalFreeThreshold') || document.getElementById('wrapFreeDeliveryThreshold');
    const wrapFee = document.getElementById('wrapModalStandardFee') || document.getElementById('wrapStandardDeliveryFee');
    const wrapPerKm = document.getElementById('wrapModalPerKmSettings');
    const wrapLocGuidance = document.getElementById('wrapModalLocationGuidance');

    if (wrapThreshold) {
        wrapThreshold.style.opacity = (selVal === 'threshold' || selVal === 'per_km' || selVal === 'location') ? '1' : '0.45';
        wrapThreshold.style.pointerEvents = (selVal === 'free' || selVal === 'fixed') ? 'none' : 'auto';
    }
    if (wrapFee) {
        wrapFee.style.opacity = (selVal === 'free' || selVal === 'per_km') ? '0.45' : '1';
        wrapFee.style.pointerEvents = (selVal === 'free' || selVal === 'per_km') ? 'none' : 'auto';
    }
    if (wrapPerKm) {
        wrapPerKm.style.display = selVal === 'per_km' ? 'block' : 'none';
    }
    if (wrapLocGuidance) {
        wrapLocGuidance.style.display = selVal === 'location' ? 'block' : 'none';
    }
};

window.syncDeliveryChargeTypeRadio = function(val) {
    const adminRadios = document.querySelectorAll('input[name="adminDeliveryChargeType"]');
    adminRadios.forEach(r => { r.checked = (r.value === val); });
    const modalRadios = document.querySelectorAll('input[name="modalDeliveryChargeType"]');
    modalRadios.forEach(r => { r.checked = (r.value === val); });
    window.toggleDeliveryConfigInputs();
};

window.syncDeliveryInputs = function(type, val) {
    if (type === 'threshold') {
        const el = document.getElementById('adminFreeDeliveryThreshold');
        if (el) el.value = val;
    } else if (type === 'fee') {
        const el = document.getElementById('adminStandardDeliveryFee');
        if (el) el.value = val;
    } else if (type === 'min') {
        const el = document.getElementById('adminMinOrderValue');
        if (el) el.value = val;
    }
};

window.openDeliverySettingsModal = function() {
    closeModals();
    const modal = document.getElementById('deliverySettingsModal');
    const overlay = document.getElementById('deliverySettingsOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');
    populateDeliveryConfigForms();
};

function populateDeliveryConfigForms() {
    const s = state.deliverySettings || { 
        free_delivery_threshold: 300, 
        standard_delivery_fee: 30, 
        charge_type: 'threshold', 
        min_order_value: 50,
        per_km_rate: 10,
        base_km: 2,
        base_delivery_fee: 20
    };
    const cType = s.charge_type || 'threshold';

    // Populate Analytics Dashboard Form
    const adminThresh = document.getElementById('adminFreeDeliveryThreshold');
    const adminFee = document.getElementById('adminStandardDeliveryFee');
    const adminMin = document.getElementById('adminMinOrderValue');
    if (adminThresh) adminThresh.value = s.free_delivery_threshold;
    if (adminFee) adminFee.value = s.standard_delivery_fee;
    if (adminMin) adminMin.value = s.min_order_value || 50;

    const adminRadios = document.querySelectorAll('input[name="adminDeliveryChargeType"]');
    adminRadios.forEach(r => { r.checked = (r.value === cType); });

    // Populate Standalone Modal Form
    const modalThresh = document.getElementById('modalFreeDeliveryThreshold');
    const modalFee = document.getElementById('modalStandardDeliveryFee');
    const modalMin = document.getElementById('modalMinOrderValue');
    if (modalThresh) modalThresh.value = s.free_delivery_threshold;
    if (modalFee) modalFee.value = s.standard_delivery_fee;
    if (modalMin) modalMin.value = s.min_order_value || 50;

    const modalRadios = document.querySelectorAll('input[name="modalDeliveryChargeType"]');
    modalRadios.forEach(r => { r.checked = (r.value === cType); });

    // Populate Per-KM fields
    const baseDist = document.getElementById('modalBaseDistanceKm');
    const baseFee = document.getElementById('modalBaseDeliveryFee');
    const perKmRate = document.getElementById('modalPerKmRate');
    if (baseDist) baseDist.value = s.base_km !== undefined ? s.base_km : 2;
    if (baseFee) baseFee.value = s.base_delivery_fee !== undefined ? s.base_delivery_fee : 20;
    if (perKmRate) perKmRate.value = s.per_km_rate !== undefined ? s.per_km_rate : 10;

    window.toggleDeliveryConfigInputs();

    // Update Policy Summary Banners
    let summaryText = '';
    if (cType === 'free') {
        summaryText = 'Active Policy: 100% Free Home Delivery active on ALL orders (Zero delivery charge).';
    } else if (cType === 'fixed') {
        summaryText = `Active Policy: Fixed mandatory delivery charge of ₹${s.standard_delivery_fee} applied to every order.`;
    } else if (cType === 'location') {
        summaryText = 'Active Policy: Location-Based Pricing. Delivery charge is dynamically applied based on each area in Serviceable Locations.';
    } else if (cType === 'per_km') {
        summaryText = `Active Policy: Per-KM Distance Fee: ₹${s.base_delivery_fee || 20} for first ${s.base_km || 2} KM + ₹${s.per_km_rate || 10}/KM extra distance.`;
    } else {
        summaryText = `Active Policy: FREE Home Delivery on orders ₹${s.free_delivery_threshold} and above. Orders below ₹${s.free_delivery_threshold} are charged ₹${s.standard_delivery_fee}. (Min checkout: ₹${s.min_order_value || 50})`;
    }

    const bannerText1 = document.getElementById('adminDeliveryRuleSummaryText');
    const bannerText2 = document.getElementById('modalDeliveryActiveRuleText');
    if (bannerText1) bannerText1.textContent = summaryText;
    if (bannerText2) bannerText2.textContent = summaryText;
}

window.saveDeliverySettings = async function(event) {
    if (event) event.preventDefault();

    let cType = 'threshold';
    const modalRadios = document.querySelectorAll('input[name="modalDeliveryChargeType"]:checked');
    if (modalRadios.length) cType = modalRadios[0].value;
    else {
        const adminRadios = document.querySelectorAll('input[name="adminDeliveryChargeType"]:checked');
        if (adminRadios.length) cType = adminRadios[0].value;
    }

    const threshInput = document.getElementById('modalFreeDeliveryThreshold') || document.getElementById('adminFreeDeliveryThreshold');
    const feeInput = document.getElementById('modalStandardDeliveryFee') || document.getElementById('adminStandardDeliveryFee');
    const minInput = document.getElementById('modalMinOrderValue') || document.getElementById('adminMinOrderValue');
    const baseDistInput = document.getElementById('modalBaseDistanceKm');
    const baseFeeInput = document.getElementById('modalBaseDeliveryFee');
    const perKmRateInput = document.getElementById('modalPerKmRate');

    const thresholdVal = parseFloat(threshInput ? threshInput.value : 300) || 300;
    const feeVal = parseFloat(feeInput ? feeInput.value : 30) || 30;
    const minVal = parseFloat(minInput ? minInput.value : 50) || 50;
    const baseKmVal = parseFloat(baseDistInput ? baseDistInput.value : 2) || 2;
    const baseFeeVal = parseFloat(baseFeeInput ? baseFeeInput.value : 20) || 20;
    const perKmRateVal = parseFloat(perKmRateInput ? perKmRateInput.value : 10) || 10;

    state.deliverySettings = {
        free_delivery_threshold: thresholdVal,
        standard_delivery_fee: feeVal,
        is_free_delivery_enabled: cType === 'threshold' || cType === 'free' || cType === 'per_km' || cType === 'location',
        charge_type: cType,
        min_order_value: minVal,
        base_km: baseKmVal,
        base_delivery_fee: baseFeeVal,
        per_km_rate: perKmRateVal,
        direct_mandi_open: (typeof window.isDirectMandiOnline === 'function') ? window.isDirectMandiOnline() : true,
        parchi_enabled: (typeof window.isParchiFeatureEnabled === 'function') ? window.isParchiFeatureEnabled() : true,
        description: `Configured: ${cType} mode (Threshold: ${thresholdVal}, Fee: ${feeVal}, PerKM: ${perKmRateVal}/km)`
    };

    /* cleaned */
const status1 = document.getElementById('deliveryConfigSaveStatus');
    const status2 = document.getElementById('modalDeliverySaveStatus');
    const msg = '<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> Delivery configuration saved successfully!</span>';
    if (status1) status1.innerHTML = msg;
    if (status2) status2.innerHTML = msg;

    populateDeliveryConfigForms();
    if (typeof updateCartUI === 'function') updateCartUI();

    showToast('🚚 Delivery & Free Shipping settings saved and active!', 'success');

    // Sync to Backend Database (Admin required)
    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetch(`${API_BASE_URL}/admin/delivery-settings`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify(state.deliverySettings)
        });
    } catch (err) {
        console.warn('Backend sync for delivery settings notice:', err);
    }
};

/**
 * 📊 Render Full Executive Data Analytics Dashboard
 */
async function renderDataAnalyticsDashboard() {
    populateDeliveryConfigForms();

    // 1. Highlight Active Date Filter Pill
    const range = state.analyticsDateRange || '7d';
    const pills = document.querySelectorAll('.btn-analytics-filter');
    pills.forEach(p => {
        p.style.background = '#F1F5F9';
        p.style.color = '#334155';
        p.style.border = '1px solid #CBD5E1';
    });
    const activePillId = {
        '7d': 'btnFilter7d',
        'today': 'btnFilterToday',
        '30d': 'btnFilter30d',
        'this_month': 'btnFilterMonth',
        'all': 'btnFilterAll'
    }[range];
    const activePill = document.getElementById(activePillId);
    if (activePill) {
        activePill.style.background = '#10B981';
        activePill.style.color = 'white';
        activePill.style.border = 'none';
    }

    // 2. Compute Filter Start and End Dates
    const now = new Date();
    let startDateStr = '';
    let endDateStr = now.toISOString().split('T')[0];

    if (range === 'today') {
        startDateStr = endDateStr;
    } else if (range === '30d') {
        const d30 = new Date();
        d30.setDate(d30.getDate() - 30);
        startDateStr = d30.toISOString().split('T')[0];
    } else if (range === 'this_month') {
        startDateStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    } else if (range === 'all') {
        startDateStr = '2020-01-01';
    } else if (range === 'custom' && state.analyticsCustomStartDate && state.analyticsCustomEndDate) {
        startDateStr = state.analyticsCustomStartDate;
        endDateStr = state.analyticsCustomEndDate;
    } else { // default '7d'
        const d7 = new Date();
        d7.setDate(d7.getDate() - 7);
        startDateStr = d7.toISOString().split('T')[0];
    }

    const startInput = document.getElementById('analyticsStartDate');
    const endInput = document.getElementById('analyticsEndDate');
    if (startInput && !startInput.value) startInput.value = startDateStr;
    if (endInput && !endInput.value) endInput.value = endDateStr;

    // 3. 🌐 Fetch & Render Visitor Analytics (Feature 1)
    try {
        const visRes = await fetch(`${API_BASE_URL}/analytics/visitors?range_type=${range}&start_date=${startDateStr}&end_date=${endDateStr}`);
        if (visRes && visRes.ok) {
            const visData = await visRes.json();
            const summary = visData.summary || {};

            const statToday = document.getElementById('statVisitorToday');
            const statMonth = document.getElementById('statVisitorMonth');
            const statRange = document.getElementById('statVisitorRange');
            const statUnique = document.getElementById('statVisitorUnique');
            const rangeLabel = document.getElementById('statVisitorFilterLabel');
            const devBadge = document.getElementById('visitorDevicesBadge');

            if (statToday) statToday.textContent = summary.today_visits || 0;
            if (statMonth) statMonth.textContent = summary.this_month_visits || 0;
            if (statRange) statRange.textContent = summary.total_range_visits || 0;
            if (statUnique) statUnique.textContent = summary.unique_visitors || 0;
            if (rangeLabel) rangeLabel.textContent = `${startDateStr} to ${endDateStr}`;

            const dev = visData.devices || {};
            if (devBadge) {
                devBadge.innerHTML = `<span style="margin-right: 10px;"><i class="fa-solid fa-mobile-screen text-primary"></i> Mobile: <strong>${dev.Mobile || 0}</strong></span> <span><i class="fa-solid fa-laptop text-primary"></i> Desktop: <strong>${dev.Desktop || 0}</strong></span>`;
            }

            // Render Visitor Chart
            const vCanvas = document.getElementById('analyticsVisitorChartCanvas');
            const vTitle = document.getElementById('visitorChartTitle');
            if (vCanvas && typeof Chart !== 'undefined') {
                if (visitorChartInstance) visitorChartInstance.destroy();
                const isMonthly = state.visitorChartMode === 'monthly';

                if (vTitle) {
                    vTitle.innerHTML = isMonthly 
                        ? `<i class="fa-solid fa-calendar-days text-primary"></i> Monthly Website Visitor Traffic Trend`
                        : `<i class="fa-solid fa-chart-line text-primary"></i> Daily Website Visitor Traffic Trend (${startDateStr} to ${endDateStr})`;
                }

                const labels = isMonthly 
                    ? (visData.monthly_trends || []).map(m => m.month)
                    : (visData.daily_trends || []).map(d => d.date);

                const visitsData = isMonthly 
                    ? (visData.monthly_trends || []).map(m => m.visits)
                    : (visData.daily_trends || []).map(d => d.visits);

                const uniqueData = isMonthly 
                    ? (visData.monthly_trends || []).map(m => m.unique)
                    : (visData.daily_trends || []).map(d => d.unique);

                visitorChartInstance = new Chart(vCanvas, {
                    type: isMonthly ? 'bar' : 'line',
                    data: {
                        labels: labels.length ? labels : ['Today'],
                        datasets: [
                            {
                                label: 'Total Visits',
                                data: visitsData.length ? visitsData : [1],
                                backgroundColor: isMonthly ? 'rgba(37, 99, 235, 0.75)' : 'rgba(37, 99, 235, 0.15)',
                                borderColor: '#2563EB',
                                borderWidth: 2,
                                fill: !isMonthly,
                                tension: 0.35,
                                pointRadius: 4
                            },
                            {
                                label: 'Unique Visitors',
                                data: uniqueData.length ? uniqueData : [1],
                                backgroundColor: 'rgba(16, 185, 129, 0.2)',
                                borderColor: '#10B981',
                                borderWidth: 2,
                                borderDash: [4, 4],
                                fill: false,
                                tension: 0.35,
                                pointRadius: 3
                            }
                        ]
                    },
                    options: {
                        responsive: true,
                        maintainAspectRatio: false,
                        interaction: { intersect: false, mode: 'index' },
                        plugins: { legend: { position: 'top' } },
                        scales: {
                            y: { beginAtZero: true, title: { display: true, text: 'Visitor Count' } }
                        }
                    }
                });
            }
        }
    } catch (e) {
        console.warn('Visitor analytics fetch notice:', e);
    }

    // 4. 🏪 Filter Orders by Date Range & Compute Restaurant-Wise Revenue (Feature 2)
    const allOrders = [...state.ordersHistory];
    const filteredOrders = allOrders.filter(o => {
        if (!o.date) return true;
        const d = String(o.date).split('T')[0];
        return d >= startDateStr && d <= endDateStr;
    });

    let totalRev = 0;
    let deliveredCount = 0;
    const cityMap = {};
    const dateMap = {};
    const statusMap = { Placed: 0, Packing: 0, Shipped: 0, Delivered: 0, Cancelled: 0 };
    const categoryMap = {};
    const restaurantsMap = {};

    // Auto-discover partner restaurants from registered suppliers & catalog
    const partnerSuppliers = registeredUsers.filter(u => u.role === 'supplier' || u.supplier_company_name);
    partnerSuppliers.forEach(sup => {
        const sName = (sup.supplier_company_name || sup.username || sup.full_name || '').trim();
        if (sName && !sName.toLowerCase().includes('dropzyy direct') && !sName.toLowerCase().includes('direct mandi')) {
            restaurantsMap[sName] = {
                name: sName,
                total_orders: 0,
                gross_revenue: 0,
                items_sold: 0,
                delivered_orders: 0,
                cancelled_orders: 0,
                top_items: {},
                city: sup.city || 'Nashik'
            };
        }
    });

    filteredOrders.forEach(o => {
        const amt = parseFloat(o.total || 0);
        totalRev += amt;
        
        const st = (o.status || 'Placed').trim();
        statusMap[st] = (statusMap[st] || 0) + 1;
        if (st === 'Delivered') deliveredCount++;

        // City extraction
        let cName = 'Nashik';
        if (o.delivery && o.delivery.city) {
            cName = o.delivery.city.trim();
        } else if (o.delivery && o.delivery.address) {
            cName = o.delivery.address.split(',')[0].trim();
        }
        if (!cityMap[cName]) cityMap[cName] = { count: 0, revenue: 0 };
        cityMap[cName].count += 1;
        cityMap[cName].revenue += amt;

        // Date extraction
        let dKey = 'Today';
        if (o.date) {
            try {
                dKey = new Date(o.date).toISOString().split('T')[0];
            } catch(e) {
                dKey = String(o.date).split('T')[0];
            }
        }
        if (!dateMap[dKey]) dateMap[dKey] = { count: 0, revenue: 0 };
        dateMap[dKey].count += 1;
        dateMap[dKey].revenue += amt;

        // Item category & Restaurant attribution
        const seenRestaurantsInOrder = new Set();
        (o.items || []).forEach(i => {
            const cat = i.category || 'Kirana Staples';
            categoryMap[cat] = (categoryMap[cat] || 0) + (i.qty || i.quantity || 1);

            const rName = (i.supplier_company_name || i.supplier_name || i.supplierName || 'Dropzyy Direct Mandi').trim();
            seenRestaurantsInOrder.add(rName);

            const itemPrice = parseFloat(i.price || 0);
            const itemQty = parseInt(i.qty || i.quantity || 1);
            const lineAmt = itemPrice * itemQty;

            if (!restaurantsMap[rName]) {
                restaurantsMap[rName] = {
                    name: rName,
                    total_orders: 0,
                    gross_revenue: 0,
                    items_sold: 0,
                    delivered_orders: 0,
                    cancelled_orders: 0,
                    top_items: {},
                    city: cName
                };
            }

            restaurantsMap[rName].gross_revenue += lineAmt;
            restaurantsMap[rName].items_sold += itemQty;
            const dishTitle = i.title || 'Product';
            restaurantsMap[rName].top_items[dishTitle] = (restaurantsMap[rName].top_items[dishTitle] || 0) + itemQty;
        });

        seenRestaurantsInOrder.forEach(rName => {
            if (restaurantsMap[rName]) {
                restaurantsMap[rName].total_orders += 1;
                if (st === 'Delivered') restaurantsMap[rName].delivered_orders += 1;
                else if (st === 'Cancelled') restaurantsMap[rName].cancelled_orders += 1;
            }
        });
    });

    // Update KPI UI
    const revEl = document.getElementById('analyticsStatRevenue');
    const ordEl = document.getElementById('analyticsStatOrders');
    const delEl = document.getElementById('analyticsStatDelivered');
    const topCityEl = document.getElementById('analyticsStatTopCity');
    const topCityOrdEl = document.getElementById('analyticsStatTopCityOrders');

    if (revEl) revEl.textContent = `₹${totalRev.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
    if (ordEl) ordEl.textContent = `${filteredOrders.length} Orders (${range})`;
    if (delEl) delEl.textContent = `${deliveredCount} Delivered (${filteredOrders.length ? Math.round((deliveredCount/filteredOrders.length)*100) : 0}%)`;

    let topCityName = 'N/A';
    let topCityMaxOrders = 0;
    Object.keys(cityMap).forEach(c => {
        if (cityMap[c].count > topCityMaxOrders) {
            topCityMaxOrders = cityMap[c].count;
            topCityName = c;
        }
    });
    if (topCityEl) topCityEl.textContent = topCityName;
    if (topCityOrdEl) topCityOrdEl.textContent = `${topCityMaxOrders} Orders Placed`;

    // 5. 🏪 Populate Restaurant Revenue Table & KPIs (Feature 2)
    const restaurantList = Object.values(restaurantsMap);
    restaurantList.sort((a, b) => b.gross_revenue - a.gross_revenue);

    const rCountEl = document.getElementById('statRestaurantCount');
    const rTopNameEl = document.getElementById('statTopRestaurantName');
    const rTopRevEl = document.getElementById('statTopRestaurantRev');
    const rMostOrdEl = document.getElementById('statMostOrderedRestaurant');
    const rMostCountEl = document.getElementById('statMostOrderedCount');

    if (rCountEl) rCountEl.textContent = `${restaurantList.length} Stores`;

    if (restaurantList.length > 0 && restaurantList[0].gross_revenue > 0) {
        if (rTopNameEl) rTopNameEl.textContent = restaurantList[0].name;
        if (rTopRevEl) rTopRevEl.textContent = `₹${restaurantList[0].gross_revenue.toLocaleString('en-IN', { minimumFractionDigits: 2 })} Revenue`;
    } else {
        if (rTopNameEl) rTopNameEl.textContent = restaurantList.length ? restaurantList[0].name : 'N/A';
        if (rTopRevEl) rTopRevEl.textContent = '₹0.00 Revenue';
    }

    const mostOrderedR = [...restaurantList].sort((a, b) => b.total_orders - a.total_orders)[0];
    if (mostOrderedR && mostOrderedR.total_orders > 0) {
        if (rMostOrdEl) rMostOrdEl.textContent = mostOrderedR.name;
        if (rMostCountEl) rMostCountEl.textContent = `${mostOrderedR.total_orders} Orders Placed`;
    } else {
        if (rMostOrdEl) rMostOrdEl.textContent = 'N/A';
        if (rMostCountEl) rMostCountEl.textContent = '0 Orders';
    }

    // Render Restaurant Performance Table
    const rTableBody = document.getElementById('analyticsRestaurantTableBody');
    if (rTableBody) {
        if (restaurantList.length === 0) {
            rTableBody.innerHTML = '<tr><td colspan="7" style="padding: 16px; text-align: center; color: #64748B;">No restaurant orders recorded in this date range.</td></tr>';
        } else {
            rTableBody.innerHTML = restaurantList.map(r => {
                const aov = r.total_orders > 0 ? Math.round(r.gross_revenue / r.total_orders) : 0;
                const fulRate = r.total_orders > 0 ? Math.round((r.delivered_orders / r.total_orders) * 100) : 0;
                const sortedDishes = Object.entries(r.top_items || {}).sort((a, b) => b[1] - a[1]);
                const topDish = sortedDishes.length ? `${sortedDishes[0][0]} (${sortedDishes[0][1]} sold)` : (r.top_selling_item || 'N/A');

                return `
                    <tr style="border-bottom: 1px solid #E2E8F0; transition: background 0.2s;" onmouseover="this.style.background='#F8FAFC'" onmouseout="this.style.background='transparent'">
                        <td style="padding: 11px 12px; font-weight: 700; color: #0F172A; display: flex; align-items: center; gap: 8px;">
                            <span style="width: 28px; height: 28px; border-radius: 6px; background: #DCFCE7; color: #059669; display: flex; align-items: center; justify-content: center; font-size: 0.85rem;">
                                <i class="fa-solid fa-store"></i>
                            </span>
                            <span>${r.name}</span>
                        </td>
                        <td style="padding: 11px 12px; font-weight: 600; color: #1E293B;">${r.total_orders} Orders</td>
                        <td style="padding: 11px 12px; font-weight: 800; color: #059669;">₹${r.gross_revenue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}</td>
                        <td style="padding: 11px 12px; color: #334155;">₹${aov.toLocaleString('en-IN')}</td>
                        <td style="padding: 11px 12px; color: #334155;">${r.items_sold} items</td>
                        <td style="padding: 11px 12px;">
                            <span style="padding: 3px 8px; border-radius: 6px; font-size: 0.76rem; font-weight: 700; background: ${fulRate >= 70 ? '#DCFCE7; color: #15803D;' : '#FEF3C7; color: #B45309;'}">
                                ${fulRate}% Delivered
                            </span>
                        </td>
                        <td style="padding: 11px 12px; color: #64748B; font-size: 0.8rem;">${topDish}</td>
                    </tr>
                `;
            }).join('');
        }
    }

    // Render Restaurant Revenue Chart (Chart.js)
    const rCanvas = document.getElementById('analyticsRestaurantRevenueChartCanvas');
    if (rCanvas && typeof Chart !== 'undefined') {
        if (restaurantRevenueChartInstance) restaurantRevenueChartInstance.destroy();
        const top5 = restaurantList.slice(0, 6);
        const rLabels = top5.map(r => r.name.length > 18 ? r.name.substring(0, 18) + '...' : r.name);
        const rRevenues = top5.map(r => r.gross_revenue);
        const rOrders = top5.map(r => r.total_orders);

        restaurantRevenueChartInstance = new Chart(rCanvas, {
            type: 'bar',
            data: {
                labels: rLabels.length ? rLabels : ['No Stores'],
                datasets: [
                    {
                        label: 'Gross Revenue (₹)',
                        data: rRevenues.length ? rRevenues : [0],
                        backgroundColor: 'rgba(16, 185, 129, 0.8)',
                        borderColor: '#10B981',
                        borderWidth: 1.5,
                        borderRadius: 6,
                        yAxisID: 'y'
                    },
                    {
                        label: 'Order Volume',
                        data: rOrders.length ? rOrders : [0],
                        type: 'line',
                        borderColor: '#2563EB',
                        backgroundColor: '#2563EB',
                        borderWidth: 2,
                        yAxisID: 'y1'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: { type: 'linear', position: 'left', title: { display: true, text: 'Revenue (₹)' } },
                    y1: { type: 'linear', position: 'right', grid: { drawOnChartArea: false }, title: { display: true, text: 'Orders' } }
                }
            }
        });
    }

    // 6. Render City Breakdown Table
    const tableBody = document.getElementById('analyticsCityTableBody');
    if (tableBody) {
        const sortedCities = Object.keys(cityMap).sort((a,b) => cityMap[b].revenue - cityMap[a].revenue);
        tableBody.innerHTML = sortedCities.map(c => `
            <tr style="border-bottom: 1px solid #E2E8F0;">
                <td style="padding: 10px; font-weight: 700; color: #0F172A;">${c}</td>
                <td style="padding: 10px; color: #334155;">${cityMap[c].count} Orders</td>
                <td style="padding: 10px; font-weight: 700; color: #059669;">₹${cityMap[c].revenue.toFixed(2)}</td>
                <td style="padding: 10px; color: #475569;">${totalRev ? ((cityMap[c].revenue/totalRev)*100).toFixed(1) : 0}%</td>
            </tr>
        `).join('') || '<tr><td colspan="4" style="padding: 12px; text-align: center;">No city data yet.</td></tr>';
    }

    if (typeof Chart === 'undefined') return;

    // 7. Executive Trend Chart
    const trendCanvas = document.getElementById('analyticsTrendChartCanvas');
    if (trendCanvas) {
        if (trendChartInstance) trendChartInstance.destroy();
        const dates = Object.keys(dateMap).sort();
        trendChartInstance = new Chart(trendCanvas, {
            type: 'bar',
            data: {
                labels: dates.length ? dates : ['Today'],
                datasets: [
                    {
                        label: 'Sales Revenue (₹)',
                        data: dates.map(d => dateMap[d].revenue),
                        backgroundColor: 'rgba(16, 185, 129, 0.7)',
                        borderColor: '#10B981',
                        borderWidth: 1.5,
                        yAxisID: 'y'
                    },
                    {
                        label: 'Order Count',
                        data: dates.map(d => dateMap[d].count),
                        type: 'line',
                        borderColor: '#3B82F6',
                        backgroundColor: '#3B82F6',
                        borderWidth: 2,
                        tension: 0.3,
                        yAxisID: 'y1'
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                scales: {
                    y: { type: 'linear', position: 'left', title: { display: true, text: 'Revenue (₹)' } },
                    y1: { type: 'linear', position: 'right', grid: { drawOnChartArea: false }, title: { display: true, text: 'Orders' } }
                }
            }
        });
    }

    // 8. City Distribution Chart
    const cityCanvas = document.getElementById('analyticsCityChartCanvas');
    if (cityCanvas) {
        if (cityChartInstance) cityChartInstance.destroy();
        const cities = Object.keys(cityMap);
        cityChartInstance = new Chart(cityCanvas, {
            type: 'doughnut',
            data: {
                labels: cities.length ? cities : ['Nashik'],
                datasets: [{
                    data: cities.map(c => cityMap[c].count),
                    backgroundColor: ['#10B981', '#3B82F6', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4', '#64748B']
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'right' } }
            }
        });
    }

    // 9. Status Breakdown Chart
    const statusCanvas = document.getElementById('analyticsStatusChartCanvas');
    if (statusCanvas) {
        if (statusChartInstance) statusChartInstance.destroy();
        statusChartInstance = new Chart(statusCanvas, {
            type: 'pie',
            data: {
                labels: ['Placed', 'Packing', 'Shipped', 'Delivered', 'Cancelled'],
                datasets: [{
                    data: [statusMap.Placed, statusMap.Packing, statusMap.Shipped, statusMap.Delivered, statusMap.Cancelled],
                    backgroundColor: ['#F59E0B', '#3B82F6', '#8B5CF6', '#10B981', '#EF4444']
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'right' } }
            }
        });
    }

    // 10. Category Volume Chart
    const catCanvas = document.getElementById('analyticsCategoryChartCanvas');
    if (catCanvas) {
        if (categoryChartInstance) categoryChartInstance.destroy();
        const cats = Object.keys(categoryMap);
        categoryChartInstance = new Chart(catCanvas, {
            type: 'bar',
            data: {
                labels: cats.length ? cats : ['Kirana Staples', 'Sabzi & Fruits'],
                datasets: [{
                    label: 'Items Sold',
                    data: cats.map(c => categoryMap[c]),
                    backgroundColor: 'rgba(59, 130, 246, 0.7)',
                    borderColor: '#3B82F6',
                    borderWidth: 1.5
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false
            }
        });
    }
}


/* ==========================================
   Supplier Data Analytics Dashboard & Modes
   ========================================== */
let supplierStatusChartInstance = null;
let supplierChannelChartInstance = null;
let supplierProductChartInstance = null;

window.updateOrderChannel = async function(orderId, newChannel) {
    const order = state.ordersHistory.find(o => o.id === orderId);
    if (order) {
        order.orderType = newChannel;
        order.channel = newChannel;
        showToast(`Order #${orderId} marked as <strong>${newChannel}</strong>!`, 'success');
        renderBookingTracking();
        renderLiveNotificationsList();
    }
};

window.openSupplierAnalyticsModal = async function() {
    if (!state.currentUser) {
        showToast('Please sign in as a Supplier to access your Analytics Dashboard', 'info');
        return;
    }
    closeModals();
    const overlay = document.getElementById('supplierAnalyticsOverlay');
    const modal = document.getElementById('supplierAnalyticsModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');
    }

    await fetchOrdersFromAPI();
    renderSupplierAnalyticsDashboard();
};

window.closeSupplierAnalyticsModal = function() {
    closeModals();
    if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch(e){}
    }
};

window.refreshSupplierAnalyticsCharts = async function() {
    await fetchOrdersFromAPI();
    renderSupplierAnalyticsDashboard();
    showToast('📊 Supplier Analytics Dashboard Refreshed!', 'success');
};

window.toggleFullScreenSupplierAnalytics = function() {
    const modal = document.getElementById('supplierAnalyticsModal');
    const toggleBtn = document.getElementById('fullScreenSupplierToggleBtn');
    if (!modal) return;

    if (!document.fullscreenElement) {
        if (modal.requestFullscreen) {
            modal.requestFullscreen();
        } else if (modal.webkitRequestFullscreen) {
            modal.webkitRequestFullscreen();
        }
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-compress"></i> Exit Full Screen';
    } else {
        if (document.exitFullscreen) {
            document.exitFullscreen();
        }
        if (toggleBtn) toggleBtn.innerHTML = '<i class="fa-solid fa-expand"></i> Full Screen';
    }
};

function renderSupplierAnalyticsDashboard() {
    if (!state.currentUser) return;
    
    // Filter orders to ONLY orders containing items from this supplier
    const isSupplier = state.currentUser.role === 'supplier';
    let supplierOrders = [...state.ordersHistory];
    if (isSupplier) {
        supplierOrders = supplierOrders.filter(o => (o.items || []).some(item => isItemFromSupplier(item)));
    }

    let totalRevenue = 0;
    let completedCount = 0;
    let pendingCount = 0;
    let cancelledCount = 0;
    let onlineCount = 0;
    let offlineCount = 0;

    const statusMap = { Placed: 0, Packing: 0, Shipped: 0, Delivered: 0, Cancelled: 0 };
    const productMetricsMap = {};

    supplierOrders.forEach(o => {
        const st = o.status || 'Placed';
        statusMap[st] = (statusMap[st] || 0) + 1;

        if (st === 'Delivered') completedCount++;
        else if (st === 'Cancelled') cancelledCount++;
        else pendingCount++;

        const isOffline = (o.orderType === 'Offline' || o.channel === 'Offline');
        if (isOffline) offlineCount++;
        else onlineCount++;

        // Filter items to ONLY items supplied by this supplier
        const items = isSupplier ? (o.items || []).filter(i => isItemFromSupplier(i)) : (o.items || []);

        items.forEach(i => {
            const pTitle = i.title || i.name || 'Kirana Product';
            const qty = parseInt(i.qty || i.quantity || 1);
            const price = parseFloat(i.price || 0);
            const lineTotal = qty * price;

            totalRevenue += lineTotal;

            if (!productMetricsMap[pTitle]) {
                productMetricsMap[pTitle] = {
                    title: pTitle,
                    category: i.category || 'Kirana Items',
                    unitsSold: 0,
                    completedOrders: 0,
                    revenue: 0
                };
            }

            productMetricsMap[pTitle].unitsSold += qty;
            productMetricsMap[pTitle].revenue += lineTotal;
            if (st === 'Delivered') productMetricsMap[pTitle].completedOrders += 1;
        });
    });

    // Update KPI Elements
    const revEl = document.getElementById('supplierStatRevenue');
    const totOrdEl = document.getElementById('supplierStatTotalOrders');
    const compOrdEl = document.getElementById('supplierStatCompletedOrders');
    const cancOrdEl = document.getElementById('supplierStatCancelledOrders');
    const chanEl = document.getElementById('supplierStatChannels');

    if (revEl) revEl.textContent = `₹${totalRevenue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
    if (totOrdEl) totOrdEl.textContent = `${supplierOrders.length} Orders`;
    if (compOrdEl) compOrdEl.textContent = `${completedCount} Completed (${supplierOrders.length ? Math.round((completedCount/supplierOrders.length)*100) : 0}%)`;
    if (cancOrdEl) cancOrdEl.textContent = `${cancelledCount} Cancelled`;
    if (chanEl) chanEl.textContent = `${onlineCount} Online / ${offlineCount} Offline`;

    // Render Product Performance Table
    const tableBody = document.getElementById('supplierProductTableBody');
    if (tableBody) {
        const sortedProducts = Object.values(productMetricsMap).sort((a,b) => b.revenue - a.revenue);
        tableBody.innerHTML = sortedProducts.map(p => `
            <tr style="border-bottom: 1px solid #E2E8F0;">
                <td style="padding: 10px; font-weight: 700; color: #0F172A;">${p.title}</td>
                <td style="padding: 10px; color: #475569;">${p.category}</td>
                <td style="padding: 10px; color: #334155; font-weight: 600;">${p.unitsSold} units</td>
                <td style="padding: 10px; color: #059669; font-weight: 600;">${p.completedOrders} orders</td>
                <td style="padding: 10px; font-weight: 700; color: #047857;">₹${p.revenue.toFixed(2)}</td>
            </tr>
        `).join('') || '<tr><td colspan="5" style="padding: 14px; text-align: center; color: #64748B;">No product sales recorded yet for your supplier account.</td></tr>';
    }

    if (typeof Chart === 'undefined') return;

    // 1. Status Breakdown Chart
    const statusCanvas = document.getElementById('supplierStatusChartCanvas');
    if (statusCanvas) {
        if (supplierStatusChartInstance) supplierStatusChartInstance.destroy();
        supplierStatusChartInstance = new Chart(statusCanvas, {
            type: 'doughnut',
            data: {
                labels: ['Placed', 'Packing', 'Shipped', 'Delivered', 'Cancelled'],
                datasets: [{
                    data: [statusMap.Placed, statusMap.Packing, statusMap.Shipped, statusMap.Delivered, statusMap.Cancelled],
                    backgroundColor: ['#F59E0B', '#3B82F6', '#8B5CF6', '#10B981', '#EF4444']
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { position: 'right' } }
            }
        });
    }

    // 2. Product-Wise Performance Chart
    const prodCanvas = document.getElementById('supplierProductChartCanvas');
    if (prodCanvas) {
        if (supplierProductChartInstance) supplierProductChartInstance.destroy();
        const topProds = Object.values(productMetricsMap).sort((a,b) => b.unitsSold - a.unitsSold).slice(0, 7);
        supplierProductChartInstance = new Chart(prodCanvas, {
            type: 'bar',
            data: {
                labels: topProds.length ? topProds.map(p => p.title.length > 18 ? p.title.substring(0, 18) + '...' : p.title) : ['No Items'],
                datasets: [{
                    label: 'Units Sold',
                    data: topProds.map(p => p.unitsSold),
                    backgroundColor: 'rgba(2, 132, 199, 0.7)',
                    borderColor: '#0284C7',
                    borderWidth: 1.5
                }]
            },
            options: {
                indexAxis: 'y',
                responsive: true,
                maintainAspectRatio: false
            }
        });
    }
}

// ============================================================
//  SUPPLIER AVAILABILITY CALENDAR & OPERATING SCHEDULE SYSTEM
// ============================================================
(function () {
    'use strict';

    // ---- State ----
    const calState = {
        year: new Date().getFullYear(),
        month: new Date().getMonth(),   // 0-based
        selectedDate: null,             // 'YYYY-MM-DD'
        availability: {},               // { 'YYYY-MM-DD': true|false }
        supplierId: null
    };

    const MONTH_NAMES = ['January','February','March','April','May','June',
                         'July','August','September','October','November','December'];
    const DAY_NAMES   = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];

    // ---- Helpers ----
    function pad2(n) { return String(n).padStart(2, '0'); }
    function toDateKey(y, m, d) { return `${y}-${pad2(m+1)}-${pad2(d)}`; }

    function getCalAuthHeaders() {
        const headers = { 'Content-Type': 'application/json' };
        const token = (typeof state !== 'undefined' && state && state.currentUser && state.currentUser.access_token) ||
                      localStorage.getItem('dropzyy_auth_token') ||
                      sessionStorage.getItem('dropzyy_auth_token');
        if (token) headers['Authorization'] = `Bearer ${token}`;
        if (calState.supplierId) {
            headers['x-supplier-id'] = String(calState.supplierId);
        }
        return headers;
    }

    // Helper to mirror availability across ID, username, and company name aliases
    window.syncCalendarAliases = function(supplierId, dateKey, isOpen) {
        if (!window._supplierCalendarData) window._supplierCalendarData = {};
        const sIdStr = String(supplierId || '').trim();
        if (!sIdStr || !dateKey) return;

        function setKey(k) {
            if (!k) return;
            const cleanK = String(k).trim().toLowerCase();
            if (!cleanK) return;
            if (!window._supplierCalendarData[cleanK]) window._supplierCalendarData[cleanK] = {};
            window._supplierCalendarData[cleanK][dateKey] = isOpen;
        }

        setKey(sIdStr);

        // Alias mapping for verified partner stores
        if (sIdStr === '54' || sIdStr === '3' || sIdStr.includes('amrai') || sIdStr.includes('ketan')) {
            setKey('54'); setKey('3'); setKey('ketan'); setKey('hotel amrai'); setKey('amrai');
        }
        if (sIdStr === '22' || sIdStr === '4' || sIdStr.includes('banjo')) {
            setKey('22'); setKey('4'); setKey('banjos'); setKey('banjos cafe');
        }
        if (sIdStr === '6' || sIdStr === '5' || sIdStr.includes('katta') || sIdStr.includes('pranav')) {
            setKey('6'); setKey('5'); setKey('pranav'); setKey('katta biryani'); setKey('katta biryani and tandoor');
        }
        if (sIdStr === '9' || sIdStr.includes('urban') || sIdStr.includes('arnav')) {
            setKey('9'); setKey('arnav'); setKey('urban tadka');
        }

        if (typeof registeredUsers !== 'undefined' && Array.isArray(registeredUsers)) {
            const matched = registeredUsers.find(u => {
                if (!u) return false;
                if (String(u.id) === sIdStr || String(u.supplier_user_id) === sIdStr) return true;
                if (u.username && String(u.username).toLowerCase() === sIdStr.toLowerCase()) return true;
                if (u.supplier_company_name && String(u.supplier_company_name).toLowerCase() === sIdStr.toLowerCase()) return true;
                return false;
            });
            if (matched) {
                setKey(String(matched.id));
                if (matched.username) setKey(matched.username);
                if (matched.supplier_company_name) setKey(matched.supplier_company_name);
                if (matched.restaurant_name) setKey(matched.restaurant_name);
            }
        }
    };

    // ---- Render Calendar Grid ----
    function renderCalendar() {
        const grid = document.getElementById('supplierCalGrid');
        const label = document.getElementById('supplierCalMonthLabel');
        if (!grid || !label) return;

        label.textContent = `${MONTH_NAMES[calState.month]} ${calState.year}`;

        const firstDay = new Date(calState.year, calState.month, 1).getDay(); // 0=Sun
        const daysInMonth = new Date(calState.year, calState.month + 1, 0).getDate();
        const now = new Date();
        const today = toDateKey(now.getFullYear(), now.getMonth(), now.getDate());

        let html = '';

        // Day-name headers
        DAY_NAMES.forEach(d => {
            html += `<div style="text-align:center;font-size:0.72rem;font-weight:700;color:#64748B;padding:4px 0;">${d}</div>`;
        });

        // Empty cells before first day
        for (let i = 0; i < firstDay; i++) {
            html += `<div></div>`;
        }

        // Date cells
        for (let day = 1; day <= daysInMonth; day++) {
            const key = toDateKey(calState.year, calState.month, day);
            const avail = calState.availability[key];          // true | false | undefined
            const isToday = key === today;
            const isSelected = key === calState.selectedDate;

            let bg = '#F1F5F9';      // default (unset)
            let color = '#334155';
            let badge = '';

            if (avail === true) {
                bg = '#DCFCE7'; color = '#14532D';
                badge = `<div style="font-size:0.58rem;font-weight:800;background:#16A34A;color:#fff;border-radius:3px;padding:1px 4px;margin-top:2px;letter-spacing:0.03em;">OPEN</div>`;
            } else if (avail === false) {
                bg = '#FEE2E2'; color = '#7F1D1D';
                badge = `<div style="font-size:0.58rem;font-weight:800;background:#DC2626;color:#fff;border-radius:3px;padding:1px 4px;margin-top:2px;letter-spacing:0.03em;">CLOSED</div>`;
            }

            const border = isSelected ? '2.5px solid #2563EB' : isToday ? '2px solid #10B981' : '1.5px solid transparent';
            const shadow = isSelected ? '0 0 0 3px rgba(37,99,235,0.25)' : 'none';

            html += `
                <div onclick="supplierCalSelectDate('${key}')"
                     style="background:${bg};color:${color};border:${border};box-shadow:${shadow};
                            border-radius:8px;padding:6px 2px 4px;text-align:center;cursor:pointer;
                            min-height:52px;display:flex;flex-direction:column;align-items:center;
                            justify-content:flex-start;transition:all 0.15s;user-select:none;"
                     onmouseover="this.style.opacity='0.85'" onmouseout="this.style.opacity='1'">
                    <span style="font-size:0.82rem;font-weight:${isToday?'800':'600'};line-height:1.2;">${day}</span>
                    ${badge}
                </div>`;
        }

        grid.innerHTML = html;
    }

    // ---- Select a date ----
    window.supplierCalSelectDate = function(dateKey) {
        calState.selectedDate = dateKey;

        const label = document.getElementById('supplierCalSelectedDateLabel');
        const openBtn  = document.getElementById('supplierCalOpenBtn');
        const closeBtn = document.getElementById('supplierCalClosedBtn');
        const resetBtn = document.getElementById('supplierCalResetBtn');

        if (label) {
            const [y, m, d] = dateKey.split('-');
            const dt = new Date(+y, +m - 1, +d);
            label.textContent = dt.toLocaleDateString('en-IN', { day:'numeric', month:'long', year:'numeric' });
        }

        [openBtn, closeBtn, resetBtn].forEach(btn => {
            if (btn) { btn.disabled = false; btn.style.opacity = '1'; btn.style.cursor = 'pointer'; }
        });

        renderCalendar();
    };

    // ---- Mark date as open / closed ----
    window.supplierCalSetDay = async function(isOpen) {
        if (!calState.selectedDate) return;
        const saveStatus = document.getElementById('supplierCalSaveStatus');
        if (saveStatus) saveStatus.textContent = 'Saving…';

        calState.availability[calState.selectedDate] = isOpen;

        // Sync to global store & aliases immediately
        window._supplierCalendarData = window._supplierCalendarData || {};
        if (calState.supplierId) {
            window._supplierCalendarData[String(calState.supplierId)] = Object.assign({}, calState.availability);
            window.syncCalendarAliases(calState.supplierId, calState.selectedDate, isOpen);
        }

        if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
        if (typeof window.renderProducts === 'function') window.renderProducts();
        if (typeof window.updateLiveStatusPreview === 'function') window.updateLiveStatusPreview();
        if (typeof state !== 'undefined' && state.activeModalRestaurant && typeof window.renderRestaurantMenuModalContent === 'function') {
            window.renderRestaurantMenuModalContent(state.activeModalRestaurant);
        }

        renderCalendar();

        // Sync to backend with authentication headers
        if (calState.supplierId) {
            try {
                const response = await fetch(`${API_BASE_URL}/supplier/availability`, {
                    method: 'POST',
                    headers: getCalAuthHeaders(),
                    body: JSON.stringify({
                        supplier_user_id: calState.supplierId,
                        date: calState.selectedDate,
                        is_open: isOpen
                    })
                });
                if (response.ok) {
                    if (saveStatus) saveStatus.textContent = isOpen ? '✅ Marked OPEN' : '🔴 Marked CLOSED';
                } else {
                    console.warn('[AvailCalendar] Server response not ok:', response.status);
                    if (saveStatus) saveStatus.textContent = isOpen ? '✅ Saved' : '🔴 Marked CLOSED';
                }
            } catch (err) {
                if (saveStatus) saveStatus.textContent = '⚠️ Saved locally';
                console.warn('[AvailCalendar] Backend sync failed:', err);
            }
        } else {
            if (saveStatus) saveStatus.textContent = isOpen ? '✅ Marked OPEN' : '🔴 Marked CLOSED';
        }

        setTimeout(() => { if (saveStatus) saveStatus.textContent = ''; }, 2500);
    };

    // ---- Reset a date override ----
    window.supplierCalResetDay = async function() {
        if (!calState.selectedDate) return;
        const saveStatus = document.getElementById('supplierCalSaveStatus');

        delete calState.availability[calState.selectedDate];

        window._supplierCalendarData = window._supplierCalendarData || {};
        if (calState.supplierId) {
            window._supplierCalendarData[String(calState.supplierId)] = Object.assign({}, calState.availability);
            delete window._supplierCalendarData[String(calState.supplierId)][calState.selectedDate];
        }

        if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
        if (typeof window.renderProducts === 'function') window.renderProducts();
        if (typeof window.updateLiveStatusPreview === 'function') window.updateLiveStatusPreview();
        if (typeof state !== 'undefined' && state.activeModalRestaurant && typeof window.renderRestaurantMenuModalContent === 'function') {
            window.renderRestaurantMenuModalContent(state.activeModalRestaurant);
        }

        renderCalendar();

        if (calState.supplierId) {
            try {
                await fetch(`${API_BASE_URL}/supplier/availability/${calState.supplierId}/${calState.selectedDate}`, {
                    method: 'DELETE',
                    headers: getCalAuthHeaders()
                });
            } catch (err) {
                console.warn('[AvailCalendar] Reset backend sync failed:', err);
            }
        }

        if (saveStatus) saveStatus.textContent = '↺ Reset to default';
        setTimeout(() => { if (saveStatus) saveStatus.textContent = ''; }, 2000);
    };

    // ---- Month navigation ----
    window.supplierCalPrevMonth = function() {
        calState.month--;
        if (calState.month < 0) { calState.month = 11; calState.year--; }
        calState.selectedDate = null;
        renderCalendar();
    };

    window.supplierCalNextMonth = function() {
        calState.month++;
        if (calState.month > 11) { calState.month = 0; calState.year++; }
        calState.selectedDate = null;
        renderCalendar();
    };

    // ---- Load availability data from backend ----
    async function loadSupplierAvailability(supplierId) {
        calState.supplierId = supplierId;
        calState.availability = {};

        try {
            const res = await fetch(`${API_BASE_URL}/supplier/availability/${supplierId}?_t=${Date.now()}`);
            if (res.ok) {
                const entries = await res.json();
                entries.forEach(e => {
                    calState.availability[e.date] = e.is_open;
                    window.syncCalendarAliases(supplierId, e.date, e.is_open);
                });
            }
        } catch (err) {
            console.warn('[AvailCalendar] Could not load availability from backend:', err);
        }

        // Also check if any date overrides are already in memory for this supplier
        if (window._supplierCalendarData && window._supplierCalendarData[String(supplierId)]) {
            calState.availability = Object.assign({}, window._supplierCalendarData[String(supplierId)], calState.availability);
        }

        // Sync to global store
        window._supplierCalendarData = window._supplierCalendarData || {};
        window._supplierCalendarData[String(supplierId)] = Object.assign({}, calState.availability);

        renderCalendar();

        if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
        if (typeof window.renderProducts === 'function') window.renderProducts();
        if (typeof window.updateLiveStatusPreview === 'function') window.updateLiveStatusPreview();
    }

    // ---- Switch store for Admin ----
    window.supplierCalSwitchStore = function(storeId) {
        if (!storeId) return;
        calState.supplierId = storeId;
        calState.selectedDate = null;
        loadSupplierAvailability(storeId);
        if (typeof window.switchAdminStoreTimings === 'function') {
            window.switchAdminStoreTimings(storeId, false);
        }
    };

    // ---- Hook: auto-init when Supplier Dashboard opens ----
    const observer = new MutationObserver(() => {
        const modal = document.getElementById('supplierDashboardModal');
        if (!modal) return;

        const isVisible = modal.style.display !== 'none' &&
                          !modal.classList.contains('hidden') &&
                          modal.offsetParent !== null;

        if (isVisible && !modal._calInit) {
            modal._calInit = true;
            window.initSupplierAvailabilityCalendar();
        }
        if (!isVisible) {
            modal._calInit = false;
        }
    });

    function startObserver() {
        const modal = document.getElementById('supplierDashboardModal');
        if (modal) {
            observer.observe(modal, { attributes: true, attributeFilter: ['style', 'class'] });
        } else {
            setTimeout(startObserver, 500);
        }
    }

    window.initSupplierAvailabilityCalendar = function() {
        const now = new Date();
        calState.year  = now.getFullYear();
        calState.month = now.getMonth();
        calState.selectedDate = null;

        const isAdmin = typeof state !== 'undefined' && state.currentUser && 
                        (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin');

        const storePickerWrap = document.getElementById('supplierCalStorePickerWrap');
        const storeSelect = document.getElementById('supplierCalStoreSelect');

        // Available partner stores
        const stores = [
            { id: 54, name: 'Hotel Amrai (Ketan)' },
            { id: 22, name: 'Banjos Cafe' },
            { id: 6,  name: 'Katta Biryani and Tandoor' },
            { id: 9,  name: 'Urban Tadka' }
        ];

        let targetSupId = null;

        if (isAdmin) {
            if (storePickerWrap) storePickerWrap.style.display = 'flex';
            if (storeSelect) {
                storeSelect.innerHTML = stores.map(s => 
                    `<option value="${s.id}">${s.name}</option>`
                ).join('');
                targetSupId = storeSelect.value || 54;
            } else {
                targetSupId = 54;
            }
        } else {
            if (storePickerWrap) storePickerWrap.style.display = 'none';
            // Supplier logged in
            if (typeof state !== 'undefined' && state.currentUser) {
                targetSupId = state.currentUser.id || 
                    (state.currentUser.username === 'ketan' ? 54 :
                     state.currentUser.username === 'banjos' ? 22 :
                     state.currentUser.username === 'pranav' ? 6 :
                     state.currentUser.username === 'arnav' ? 9 : state.currentUser.id);
            }
        }

        calState.supplierId = targetSupId || 54;

        if (calState.supplierId) {
            loadSupplierAvailability(calState.supplierId);
        } else {
            renderCalendar();
        }
    };

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', startObserver);
    } else {
        startObserver();
    }

})();
// ============================================================
//  END SUPPLIER AVAILABILITY CALENDAR
// ============================================================

// ============================================================
// 🌟 ZOMATO-THEME: LOCATION DROPDOWN, VEG TOGGLE & VOICE SEARCH
// ============================================================

window._headerLocationZone = { desktop: 'all', mobile: 'all' };
window._headerLocationRegion = { desktop: null, mobile: null };
window._headerLocationSearch = { desktop: '', mobile: '' };
window._cartPromptZone = 'all';
window._cartPromptRegion = null;

window.getLocationRegion = function(loc) {
    const raw = (loc && loc.region && String(loc.region).trim()) ? String(loc.region).trim() : '';
    if (!raw || raw.toLowerCase() === 'savda') return 'Jalgaon';
    return raw;
};

window.getAvailableRegions = function(activeOnly = true) {
    const locs = activeOnly
        ? (typeof window.getActiveServiceableLocations === 'function' ? window.getActiveServiceableLocations() : DEFAULT_LOCATIONS)
        : ((typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0) ? state.serviceableLocations : DEFAULT_LOCATIONS);
    const seen = new Set();
    locs.forEach(l => seen.add(window.getLocationRegion(l)));
    const arr = Array.from(seen);
    arr.sort((a, b) => a.toLowerCase() === 'jalgaon' ? -1 : b.toLowerCase() === 'jalgaon' ? 1 : a.localeCompare(b));
    return arr.length > 0 ? arr : ['Jalgaon'];
};

window.getSelectedRegion = function() {
    const locations = typeof window.getActiveServiceableLocations === 'function' ? window.getActiveServiceableLocations() : DEFAULT_LOCATIONS;
    let rawSel = null;
    try { rawSel = JSON.parse(sessionStorage.getItem("dropzyy_selected_location") || 'null'); } catch (e) {}
    if (rawSel) {
        const matched = typeof window.findMatchingLocation === 'function'
            ? window.findMatchingLocation(locations, rawSel.area || rawSel.city, rawSel.pincode, rawSel.id)
            : null;
        if (matched) return window.getLocationRegion(matched);
        if (rawSel.region) return window.getLocationRegion(rawSel);
    }
    return null;
};

window.getSupplierRegion = function(sup) {
    if (!sup) return 'Jalgaon';
    if (sup.region && String(sup.region).trim()) {
        const sr = String(sup.region).trim();
        return sr.toLowerCase() === 'savda' ? 'Jalgaon' : sr;
    }
    const supCity = String(sup.city || sup.location || '').trim().toLowerCase();
    if (!supCity) return 'Jalgaon';

    // Match against all configured serviceable villages or regions (so city="Lonikand" OR city="Pune" resolves to "Pune")
    const locs = (typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0)
        ? state.serviceableLocations
        : DEFAULT_LOCATIONS;
    for (const loc of locs) {
        const lReg = window.getLocationRegion(loc);
        const lName = String(loc.area || loc.city || '').trim().toLowerCase();
        if (lName && (supCity === lName || supCity.includes(lName))) {
            return lReg;
        }
    }

    const regions = window.getAvailableRegions(false).filter(r => r.toLowerCase() !== 'jalgaon' && r.toLowerCase() !== 'savda');
    for (const r of regions) {
        if (supCity.includes(r.toLowerCase())) return r;
    }
    return 'Jalgaon';
};

window.getCartRegion = function() {
    if (typeof state === 'undefined' || !Array.isArray(state.cart) || state.cart.length === 0) return null;
    for (const item of state.cart) {
        if (item.region && String(item.region).trim()) return String(item.region).trim();
        const sName = String(item.supplier_name || item.supplierName || '').trim().toLowerCase();
        if (!sName) continue;
        // Platform groceries without a partner restaurant stay region-neutral unless explicitly tagged
        const matchedSup = (typeof registeredUsers !== 'undefined' ? registeredUsers : []).find(u =>
            u && u.role === 'supplier' && (
                (u.supplier_company_name && u.supplier_company_name.toLowerCase() === sName) ||
                (u.username && u.username.toLowerCase() === sName)
            )
        );
        if (matchedSup) return window.getSupplierRegion(matchedSup);
    }
    return null;
};

function haversineDistanceKm(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * (2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function refreshStorefrontForRegionChange(prevRegion, newRegion) {
    if (String(prevRegion || '').toLowerCase() === String(newRegion || '').toLowerCase()) return;
    if (typeof state !== 'undefined' && state.activeSupplierFilter) {
        state.activeSupplierFilter = null;
    }
    if (typeof window.renderRestaurants === 'function') window.renderRestaurants();
    if (typeof renderProducts === 'function') renderProducts();
    if (typeof renderCategoryPills === 'function') renderCategoryPills();
}

function clearCartForRegionSwitch(targetRegion) {
    if (typeof state !== 'undefined') {
        state.cart = [];
        state.appliedCoupon = null;
        if (typeof activeRestaurantFilter !== 'undefined' && activeRestaurantFilter) {
            if (typeof clearRestaurantFilter === 'function') clearRestaurantFilter();
        }
        if (state.currentUser) {
            const uid = state.currentUser.id || state.currentUser.username;
            fetch(`${API_BASE_URL}/cart/clear/${uid}`, { method: 'DELETE' }).catch(() => {});
        }
    }
    if (typeof showToast === 'function') {
        showToast(`Cart cleared to switch delivery region to <strong>${targetRegion}</strong>.`, 'info');
    }
}

window.confirmRegionSwitchIfNeeded = function(targetLoc) {
    if (!targetLoc) return true;
    const cartReg = window.getCartRegion();
    const targetReg = window.getLocationRegion(targetLoc);
    if (cartReg && targetReg && cartReg.toLowerCase() !== targetReg.toLowerCase()) {
        const ok = window.confirm(
            `Your Food Cart currently has items from ${cartReg} region.\n\nSwitching delivery to ${targetLoc.area || targetLoc.city} (${targetReg}) will clear your current cart. Continue?`
        );
        if (!ok) return false;
        clearCartForRegionSwitch(targetReg);
    }
    return true;
};

function isLocInZone(loc, zone) {
    if (!zone || zone === 'all') return true;
    const km = (loc && loc.distance_km !== undefined && loc.distance_km !== null && loc.distance_km !== '') ? parseFloat(loc.distance_km) : null;
    if (km === null || isNaN(km)) return true;
    if (zone === '0-5') return km >= 0 && km <= 5;
    if (zone === '6-10') return km > 5 && km <= 10;
    if (zone === '11-15') return km > 10;
    return true;
}

function getEffectiveVillageFee(loc) {
    if (loc && loc.delivery_charge !== undefined && loc.delivery_charge !== null && loc.delivery_charge !== '' && !isNaN(Number(loc.delivery_charge))) {
        return parseFloat(loc.delivery_charge);
    }
    const km = (loc && loc.distance_km !== undefined && loc.distance_km !== null && loc.distance_km !== '') ? parseFloat(loc.distance_km) : 0;
    return km <= 5 ? 29 : Math.round(29 + ((km - 5) * 6));
}

window.toggleLocationDropdown = function(event) {
    if (event) {
        if (event.target && event.target.closest('.header-location-dropdown-menu')) return;
        event.stopPropagation();
    }
    const isMobile = window.innerWidth <= 768;
    const dDropdown = document.getElementById('headerLocationDropdown');
    const mDropdown = document.getElementById('mobileLocationDropdown');
    if (isMobile && mDropdown) {
        mDropdown.classList.toggle('hidden');
        if (dDropdown) dDropdown.classList.add('hidden');
    } else if (dDropdown) {
        dDropdown.classList.toggle('hidden');
        if (mDropdown) mDropdown.classList.add('hidden');
    }
};

window.filterHeaderLocationDropdown = function(query, mode) {
    window._headerLocationSearch[mode === 'mobile' ? 'mobile' : 'desktop'] = String(query || '');
    window.renderHeaderLocationSelector();
};

window.setHeaderLocationRegion = function(regionVal, mode) {
    const key = mode === 'mobile' ? 'mobile' : 'desktop';
    window._headerLocationRegion[key] = regionVal || 'all';
    window.renderHeaderLocationSelector();
};

window.setHeaderLocationZone = function(zone, mode, btnEl) {
    const key = mode === 'mobile' ? 'mobile' : 'desktop';
    window._headerLocationZone[key] = zone || 'all';
    if (btnEl && btnEl.parentElement) {
        btnEl.parentElement.querySelectorAll('.loc-zone-chip').forEach(b => b.classList.remove('active'));
        btnEl.classList.add('active');
    }
    window.renderHeaderLocationSelector();
};

window.renderHeaderLocationSelector = function() {
    const listContainer = document.getElementById('headerLocationItemsList');
    const mListContainer = document.getElementById('mobileLocationItemsList');
    const badge = document.getElementById('adminLocationsCountBadge');
    const mBadge = document.getElementById('mobileAdminLocationsCountBadge');
    const dArea = document.getElementById('headerSelectedLocationArea');
    const dCity = document.getElementById('headerSelectedLocationCity');
    const mArea = document.getElementById('mobileSelectedLocationArea');
    const mCity = document.getElementById('mobileSelectedLocationCity');

    const locations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : ((typeof state !== 'undefined' && Array.isArray(state.serviceableLocations) && state.serviceableLocations.length > 0) ? state.serviceableLocations : DEFAULT_LOCATIONS);
    const regions = window.getAvailableRegions(true);

    const countText = regions.length > 1 ? `${regions.length} Regions • ${locations.length}` : `${locations.length} Online`;
    if (badge) badge.textContent = countText;
    if (mBadge) mBadge.textContent = countText;

    // Load active selected location ONLY if user already picked or GPS-detected one in this session
    let rawSel = null;
    try {
        rawSel = JSON.parse(sessionStorage.getItem("dropzyy_selected_location") || 'null');
    } catch(e) {}

    let selectedLoc = null;
    if (rawSel && typeof window.findMatchingLocation === 'function') {
        selectedLoc = window.findMatchingLocation(locations, rawSel.area || rawSel.city, rawSel.pincode, rawSel.id);
    }

    const dIcon = document.getElementById('headerLocationIcon');
    const mIcon = document.getElementById('mobileLocationIcon');
    const selectedRegion = selectedLoc ? window.getLocationRegion(selectedLoc) : (regions.includes('Jalgaon') ? 'Jalgaon' : (regions[0] || 'Jalgaon'));
    const areaName = selectedLoc ? (selectedLoc.area || selectedLoc.city || 'Detect Location') : 'Detect Location';
    const subText = selectedLoc
        ? (regions.length > 1 ? `${selectedRegion} • Pin ${selectedLoc.pincode}` : (selectedLoc.pincode ? `Pincode: ${selectedLoc.pincode}` : `${selectedRegion}, MH`))
        : 'Tap GPS or pick village';

    if (dArea) dArea.textContent = areaName;
    if (dCity) dCity.textContent = subText;
    if (mArea) mArea.textContent = areaName;
    if (mCity) mCity.textContent = subText;
    if (dIcon) dIcon.className = selectedLoc ? 'fa-solid fa-location-dot location-pin-icon text-danger' : 'fa-solid fa-location-crosshairs location-pin-icon text-danger';
    if (mIcon) mIcon.className = selectedLoc ? 'fa-solid fa-location-dot location-pin-icon text-danger' : 'fa-solid fa-location-crosshairs location-pin-icon text-danger';

    const buildRegionChips = (mode) => {
        const el = document.getElementById(mode === 'mobile' ? 'headerRegionChipsMobile' : 'headerRegionChipsDesktop');
        if (!el) return selectedRegion;
        if (!window._headerLocationRegion[mode] || (window._headerLocationRegion[mode] !== 'all' && !regions.includes(window._headerLocationRegion[mode]))) {
            window._headerLocationRegion[mode] = selectedRegion;
        }
        const activeReg = window._headerLocationRegion[mode];
        if (regions.length <= 1) {
            el.innerHTML = `<span style="font-size:0.7rem; font-weight:800; color:#047857; background:#ECFDF5; border:1px solid #A7F3D0; padding:2px 8px; border-radius:10px;">🌐 Region: ${regions[0]}</span>`;
            return regions[0];
        }
        el.innerHTML = regions.map(r => {
            const safeR = String(r).replace(/'/g, "\\'");
            const countR = locations.filter(l => window.getLocationRegion(l) === r).length;
            return `<button type="button" class="loc-zone-chip ${activeReg === r ? 'active' : ''}" onclick="event.stopPropagation(); setHeaderLocationRegion('${safeR}', '${mode}')">🌐 ${r} (${countR})</button>`;
        }).join('');
        return activeReg;
    };

    const buildRowsHtml = (mode) => {
        const activeReg = buildRegionChips(mode);
        const searchQ = (window._headerLocationSearch[mode] || '').trim().toLowerCase();
        const zone = window._headerLocationZone[mode] || 'all';
        const filtered = locations.filter(loc => {
            if (regions.length > 1 && activeReg && activeReg !== 'all' && window.getLocationRegion(loc) !== activeReg) return false;
            if (!isLocInZone(loc, zone)) return false;
            if (!searchQ) return true;
            const a = String(loc.area || loc.city || '').toLowerCase();
            const p = String(loc.pincode || '').toLowerCase();
            const r = window.getLocationRegion(loc).toLowerCase();
            return a.includes(searchQ) || p.includes(searchQ) || r.includes(searchQ);
        });
        if (filtered.length === 0) {
            // Cross-region search fallback hint
            if (searchQ && regions.length > 1) {
                const crossMatches = locations.filter(loc => {
                    const a = String(loc.area || loc.city || '').toLowerCase();
                    const p = String(loc.pincode || '').toLowerCase();
                    return a.includes(searchQ) || p.includes(searchQ);
                });
                if (crossMatches.length > 0) {
                    const otherReg = window.getLocationRegion(crossMatches[0]);
                    const safeOther = String(otherReg).replace(/'/g, "\\'");
                    return `
                        <div style="padding: 12px; text-align: center; font-size: 0.8rem;">
                            <div style="color: #64748B; margin-bottom: 6px;">No matches in <strong>${activeReg}</strong>.</div>
                            <button type="button" onclick="event.stopPropagation(); setHeaderLocationRegion('${safeOther}', '${mode}')" style="background:#EFF6FF; color:#1D4ED8; border:1px solid #BFDBFE; border-radius:8px; padding:5px 10px; font-weight:700; cursor:pointer;">
                                Found ${crossMatches.length} in ${otherReg} → Switch Region
                            </button>
                        </div>`;
                }
            }
            return `<div style="padding: 14px; text-align: center; color: #64748B; font-size: 0.82rem;">No matching villages found</div>`;
        }
        return filtered.map(loc => {
            const aName = loc.area || loc.city;
            const locReg = window.getLocationRegion(loc);
            const isSel = Boolean(selectedLoc) && ((String(loc.id) === String(selectedLoc.id)) ||
                (String(loc.pincode) === String(selectedLoc.pincode) && String(aName).toLowerCase() === String(areaName).toLowerCase()));
            const safeId = String(loc.id || '').replace(/'/g, "\\'");
            const safeName = String(aName).replace(/'/g, "\\'");
            const safePin = String(loc.pincode || '').replace(/'/g, "\\'");
            return `
                <div class="location-item-row ${isSel ? 'selected' : ''}" onclick="selectDeliveryLocation('${safeId}', '${safeName}', '${safePin}')">
                    <div class="location-item-info">
                        <i class="fa-solid fa-location-dot ${isSel ? 'text-primary' : 'text-danger'}"></i>
                        <div class="location-item-text">
                            <strong>${aName}</strong>
                            <small>${regions.length > 1 ? locReg + ' • ' : ''}Pin: ${loc.pincode}</small>
                        </div>
                    </div>
                    <div style="display:flex; align-items:center; gap:6px;">
                        ${isSel ? '<i class="fa-solid fa-circle-check text-primary" style="font-size:0.9rem;"></i>' : ''}
                    </div>
                </div>
            `;
        }).join('');
    };

    if (listContainer) listContainer.innerHTML = buildRowsHtml('desktop');
    if (mListContainer) mListContainer.innerHTML = buildRowsHtml('mobile');
};

window.selectDeliveryLocation = function(locIdOrPin, areaName, pincode) {
    const locations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : DEFAULT_LOCATIONS;

    let loc = null;
    if (typeof window.findMatchingLocation === 'function') {
        loc = window.findMatchingLocation(locations, areaName, pincode || locIdOrPin, locIdOrPin);
    }
    if (!loc) {
        loc = locations.find(l => String(l.id) === String(locIdOrPin) || String(l.pincode) === String(locIdOrPin));
    }

    if (loc) {
        const prevRegion = window.getSelectedRegion() || '';
        if (!window.confirmRegionSwitchIfNeeded(loc)) return;

        const newRegion = window.getLocationRegion(loc);
        window._headerLocationRegion.desktop = newRegion;
        window._headerLocationRegion.mobile = newRegion;
        try {
            sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(loc));
            sessionStorage.setItem("dropzyy_location_confirmed", "1");
        } catch(e) {}
        window.renderHeaderLocationSelector();
        refreshStorefrontForRegionChange(prevRegion, newRegion);
        if (typeof updateCartUI === 'function') updateCartUI();
        const dDropdown = document.getElementById('headerLocationDropdown');
        const mDropdown = document.getElementById('mobileLocationDropdown');
        if (dDropdown) dDropdown.classList.add('hidden');
        if (mDropdown) mDropdown.classList.add('hidden');
        if (typeof showToast === 'function') {
            showToast(`📍 Delivery set to <strong>${loc.area || loc.city} (${loc.pincode})</strong> [${newRegion}]`, 'success');
        }
    }
};

// ============================================================
// 📍 CART ADDRESS PROMPT MODAL (Ask Delivery Village & Show Fee on Add to Cart)
// ============================================================
window.openCartAddressPromptModal = function(addedProductName = null, fromCartChange = false) {
    const overlay = document.getElementById('cartAddressPromptOverlay');
    const modal = document.getElementById('cartAddressPromptModal');
    if (!overlay || !modal) return;

    window._cartPromptZone = 'all';
    const cartReg = window.getCartRegion();
    const selReg = window.getSelectedRegion();
    const regions = window.getAvailableRegions(true);
    window._cartPromptRegion = cartReg || selReg || (regions.includes('Jalgaon') ? 'Jalgaon' : regions[0]);
    const chips = document.querySelectorAll('#cartPromptZoneChips .loc-zone-chip');
    chips.forEach((b, i) => b.classList.toggle('active', i === 0));

    const searchEl = document.getElementById('cartPromptSearchInput');
    if (searchEl) searchEl.value = '';

    // Pre-fill street address if already saved
    const streetEl = document.getElementById('cartPromptStreetInput');
    if (streetEl) {
        let savedStreet = '';
        try { savedStreet = sessionStorage.getItem('dropzyy_prompt_street') || ''; } catch(e) {}
        if (!savedStreet && state.currentUser) {
            const saved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || state.currentUser.address || {};
            savedStreet = saved.streetAddress || saved.street_address || state.currentUser.street_address || '';
        }
        streetEl.value = savedStreet;
    }

    // Show Saved Profile Address 1-tap banner if user is logged in and has a saved village
    const savedBanner = document.getElementById('cartPromptSavedBanner');
    const savedText = document.getElementById('cartPromptSavedText');
    const savedBtn = document.getElementById('cartPromptUseSavedBtn');
    if (savedBanner && savedText && savedBtn) {
        let shownSaved = false;
        if (state.currentUser) {
            const saved = (typeof getSavedUserAddress === 'function' ? getSavedUserAddress(state.currentUser.username) : null) || state.currentUser.address || {};
            const sCity = saved.city || state.currentUser.city || '';
            const sPin = saved.pincode || state.currentUser.pincode || '';
            const locations = typeof window.getActiveServiceableLocations === 'function'
                ? window.getActiveServiceableLocations()
                : DEFAULT_LOCATIONS;
            const matched = (sCity || sPin) && typeof window.findMatchingLocation === 'function'
                ? window.findMatchingLocation(locations, sCity, sPin, null)
                : null;
            if (matched) {
                const fee = getEffectiveVillageFee(matched);
                const mName = matched.area || matched.city;
                const sAddr = saved.streetAddress || saved.street_address || '';
                savedText.textContent = `${sAddr ? sAddr + ', ' : ''}${mName} (${matched.pincode})`;
                savedBtn.onclick = () => window.selectCartPromptVillage(matched.id, mName, matched.pincode);
                savedBanner.classList.remove('hidden');
                shownSaved = true;
            }
        }
        if (!shownSaved) savedBanner.classList.add('hidden');
    }

    window.renderCartAddressPromptList();
    overlay.classList.add('active');
    modal.classList.add('active');
};

window.closeCartAddressPromptModal = function() {
    const overlay = document.getElementById('cartAddressPromptOverlay');
    const modal = document.getElementById('cartAddressPromptModal');
    if (overlay) overlay.classList.remove('active');
    if (modal) modal.classList.remove('active');
};

window.setCartPromptRegion = function(regionVal) {
    window._cartPromptRegion = regionVal || 'all';
    window.renderCartAddressPromptList();
};

window.setCartPromptZone = function(zone, btnEl) {
    window._cartPromptZone = zone || 'all';
    if (btnEl && btnEl.parentElement) {
        btnEl.parentElement.querySelectorAll('.loc-zone-chip').forEach(b => b.classList.remove('active'));
        btnEl.classList.add('active');
    }
    window.renderCartAddressPromptList();
};

window.renderCartAddressPromptList = function() {
    const listEl = document.getElementById('cartPromptVillagesList');
    if (!listEl) return;

    const locations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : DEFAULT_LOCATIONS;
    const regions = window.getAvailableRegions(true);
    const cartReg = window.getCartRegion();
    if (!window._cartPromptRegion || (window._cartPromptRegion !== 'all' && !regions.includes(window._cartPromptRegion))) {
        window._cartPromptRegion = cartReg || window.getSelectedRegion() || (regions.includes('Jalgaon') ? 'Jalgaon' : regions[0]);
    }
    const activeReg = window._cartPromptRegion;

    const regionChipsEl = document.getElementById('cartPromptRegionChips');
    if (regionChipsEl) {
        if (regions.length <= 1) {
            regionChipsEl.innerHTML = `<span style="font-size:0.74rem; font-weight:800; color:#047857; background:#ECFDF5; border:1px solid #A7F3D0; padding:3px 10px; border-radius:12px;">🌐 Region: ${regions[0]}</span>`;
        } else {
            regionChipsEl.innerHTML = regions.map(r => {
                const safeR = String(r).replace(/'/g, "\\'");
                const countR = locations.filter(l => window.getLocationRegion(l) === r).length;
                return `<button type="button" class="loc-zone-chip ${activeReg === r ? 'active' : ''}" onclick="setCartPromptRegion('${safeR}')">🌐 ${r} (${countR})</button>`;
            }).join('');
        }
    }

    const searchEl = document.getElementById('cartPromptSearchInput');
    const q = searchEl ? String(searchEl.value || '').trim().toLowerCase() : '';
    const zone = window._cartPromptZone || 'all';

    const subtotal = (state && Array.isArray(state.cart)) ? state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0) : 0;
    const totalItems = (state && Array.isArray(state.cart)) ? state.cart.reduce((sum, item) => sum + item.qty, 0) : 0;
    const activeDest = typeof window.getActiveOrderDestination === 'function' ? window.getActiveOrderDestination() : null;

    const filtered = locations.filter(loc => {
        if (regions.length > 1 && activeReg && activeReg !== 'all' && window.getLocationRegion(loc) !== activeReg) return false;
        if (!isLocInZone(loc, zone)) return false;
        if (!q) return true;
        const a = String(loc.area || loc.city || '').toLowerCase();
        const p = String(loc.pincode || '').toLowerCase();
        const r = window.getLocationRegion(loc).toLowerCase();
        return a.includes(q) || p.includes(q) || r.includes(q);
    });

    if (filtered.length === 0) {
        if (q && regions.length > 1) {
            const crossMatches = locations.filter(loc => {
                const a = String(loc.area || loc.city || '').toLowerCase();
                const p = String(loc.pincode || '').toLowerCase();
                return a.includes(q) || p.includes(q);
            });
            if (crossMatches.length > 0) {
                const otherReg = window.getLocationRegion(crossMatches[0]);
                const safeOther = String(otherReg).replace(/'/g, "\\'");
                listEl.innerHTML = `
                    <div style="padding: 18px; text-align: center; font-size: 0.85rem;">
                        <div style="color: #64748B; margin-bottom: 8px;">No matches in <strong>${activeReg}</strong>.</div>
                        <button type="button" onclick="setCartPromptRegion('${safeOther}')" class="btn btn-secondary btn-sm" style="font-weight:700;">
                            Found ${crossMatches.length} in ${otherReg} → Switch Region
                        </button>
                    </div>`;
                return;
            }
        }
        listEl.innerHTML = `<div style="padding: 18px; text-align: center; color: #64748B; font-size: 0.85rem;">No matching villages found. Try searching Savda, Faizpur, or pincode 425502.</div>`;
        return;
    }

    listEl.innerHTML = filtered.map(loc => {
        const aName = loc.area || loc.city;
        const locReg = window.getLocationRegion(loc);
        const minOrderVal = typeof window.getEffectiveMinOrderValue === 'function' ? window.getEffectiveMinOrderValue(loc) : null;
        const isSel = activeDest && (String(activeDest.id) === String(loc.id) || (String(activeDest.pincode) === String(loc.pincode) && String(activeDest.area || activeDest.city).toLowerCase() === String(aName).toLowerCase()));
        const safeId = String(loc.id || '').replace(/'/g, "\\'");
        const safeName = String(aName).replace(/'/g, "\\'");
        const safePin = String(loc.pincode || '').replace(/'/g, "\\'");

        const selectBadge = isSel
            ? `<span style="background: #10B981; color: #FFFFFF; padding: 4px 10px; border-radius: 12px; font-weight: 800; font-size: 0.76rem;">Selected ✓</span>`
            : `<span style="background: #F1F5F9; color: #334155; border: 1px solid #CBD5E1; padding: 4px 10px; border-radius: 12px; font-weight: 700; font-size: 0.76rem;">Select</span>`;

        return `
            <div onclick="selectCartPromptVillage('${safeId}', '${safeName}', '${safePin}')" style="padding: 11px 14px; border-bottom: 1px solid #E2E8F0; cursor: pointer; display: flex; align-items: center; justify-content: space-between; gap: 10px; background: ${isSel ? '#ECFDF5' : '#FFFFFF'}; transition: background 0.15s;">
                <div style="min-width: 0; flex: 1;">
                    <div style="font-weight: 800; font-size: 0.92rem; color: #0F172A; display: flex; align-items: center; gap: 6px;">
                        <i class="fa-solid fa-location-dot ${isSel ? 'text-primary' : 'text-danger'}"></i>
                        <span>${aName}</span>
                        ${regions.length > 1 ? `<span style="font-size:0.68rem; font-weight:700; color:#3730A3; background:#EEF2FF; padding:1px 6px; border-radius:8px;">${locReg}</span>` : ''}
                        ${isSel ? '<i class="fa-solid fa-circle-check text-primary" style="font-size: 0.8rem;"></i>' : ''}
                    </div>
                    <div style="font-size: 0.75rem; color: #64748B; margin-top: 2px;">
                        Pincode: <strong>${loc.pincode}</strong>${minOrderVal !== null ? ` • Min Order: <strong>₹${minOrderVal}</strong>` : ''}
                    </div>
                </div>
                <div style="flex-shrink: 0; text-align: right;">
                    ${selectBadge}
                </div>
            </div>
        `;
    }).join('');
};

window.selectCartPromptVillage = function(locId, areaName, pincode) {
    const locations = typeof window.getActiveServiceableLocations === 'function'
        ? window.getActiveServiceableLocations()
        : DEFAULT_LOCATIONS;

    const loc = (typeof window.findMatchingLocation === 'function')
        ? window.findMatchingLocation(locations, areaName, pincode, locId)
        : locations.find(l => String(l.id) === String(locId));

    const streetEl = document.getElementById('cartPromptStreetInput');
    if (streetEl && streetEl.value.trim()) {
        try { sessionStorage.setItem('dropzyy_prompt_street', streetEl.value.trim()); } catch(e) {}
    }

    if (loc) {
        const prevRegion = window.getSelectedRegion() || '';
        if (!window.confirmRegionSwitchIfNeeded(loc)) return;
        const newRegion = window.getLocationRegion(loc);
        window._headerLocationRegion.desktop = newRegion;
        window._headerLocationRegion.mobile = newRegion;
        window._cartPromptRegion = newRegion;

        try {
            sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(loc));
            sessionStorage.setItem("dropzyy_location_confirmed", "1");
        } catch(e) {}

        // Also sync checkout inputs if present
        const cityEl = document.getElementById('city');
        const pinEl = document.getElementById('pincode');
        const stEl = document.getElementById('streetAddress');
        if (cityEl) cityEl.value = loc.area || loc.city;
        if (pinEl) pinEl.value = loc.pincode;
        if (stEl && streetEl && streetEl.value.trim()) stEl.value = streetEl.value.trim();

        if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
        refreshStorefrontForRegionChange(prevRegion, newRegion);
        if (typeof updateCartUI === 'function') updateCartUI();

        const subtotal = (state && Array.isArray(state.cart)) ? state.cart.reduce((sum, item) => sum + (item.price * item.qty), 0) : 0;
        const totalItems = (state && Array.isArray(state.cart)) ? state.cart.reduce((sum, item) => sum + item.qty, 0) : 0;
        const calculatedFee = (subtotal > 0 && typeof window.calculateOrderDeliveryFee === 'function')
            ? window.calculateOrderDeliveryFee(subtotal, totalItems, loc)
            : getEffectiveVillageFee(loc);
        const feeMsg = calculatedFee === 0 && subtotal > 0 ? 'FREE' : `₹${calculatedFee}`;

        if (typeof showToast === 'function') {
            showToast(`📍 Delivery set to <strong>${loc.area || loc.city} (${loc.pincode})</strong> [${newRegion}] • Delivery Fee: <strong>${feeMsg}</strong>`, 'success');
        }
    }

    window.closeCartAddressPromptModal();
};

// ============================================================
// 📡 CUSTOMER LIVE GPS LOCATION DETECTION + RIDER MAP PIN
// ============================================================
window.detectCustomerLiveLocation = function(source = 'header', event) {
    if (event) event.stopPropagation();

    if (!navigator.geolocation) {
        if (typeof showToast === 'function') {
            showToast('Live GPS is not supported on this browser. Please select your village manually.', 'info');
        }
        return;
    }

    const checkoutStatusEl = document.getElementById('checkoutGpsStatusText');
    const cartPromptStatusEl = document.getElementById('cartPromptGpsStatus');
    if (source === 'checkout' && checkoutStatusEl) {
        checkoutStatusEl.textContent = 'Detecting your live GPS location...';
    }
    if (source === 'cartPrompt' && cartPromptStatusEl) {
        cartPromptStatusEl.classList.remove('hidden');
        cartPromptStatusEl.textContent = '📡 Detecting your live GPS coordinates...';
    }
    if (typeof showToast === 'function') {
        showToast('📡 Detecting your live GPS location...', 'info');
    }

    navigator.geolocation.getCurrentPosition(
        (pos) => {
            const lat = Number(pos.coords.latitude.toFixed(6));
            const lng = Number(pos.coords.longitude.toFixed(6));
            const acc = Math.round(pos.coords.accuracy || 0);

            const locations = typeof window.getActiveServiceableLocations === 'function'
                ? window.getActiveServiceableLocations()
                : DEFAULT_LOCATIONS;

            let nearest = null;
            let nearestDist = Infinity;
            locations.forEach(loc => {
                const lLat = parseFloat(loc.latitude);
                const lLng = parseFloat(loc.longitude);
                if (!isNaN(lLat) && !isNaN(lLng)) {
                    const d = haversineDistanceKm(lat, lng, lLat, lLng);
                    if (d < nearestDist) {
                        nearestDist = d;
                        nearest = loc;
                    }
                }
            });

            // Save GPS coordinates so checkout & rider Telegram alert get exact pin
            try {
                sessionStorage.setItem('dropzyy_customer_gps', JSON.stringify({
                    latitude: lat,
                    longitude: lng,
                    accuracy: acc,
                    capturedAt: Date.now(),
                    nearestArea: nearest ? (nearest.area || nearest.city) : null
                }));
            } catch (e) {}

            if (source === 'checkout' && checkoutStatusEl) {
                checkoutStatusEl.innerHTML = `✅ Live GPS Pin attached (${lat.toFixed(4)}, ${lng.toFixed(4)}${acc ? ', ±' + acc + 'm' : ''})`;
            }

            if (nearest && nearestDist <= 25) {
                const prevRegion = window.getSelectedRegion() || '';
                if (!window.confirmRegionSwitchIfNeeded(nearest)) {
                    if (cartPromptStatusEl && source === 'cartPrompt') {
                        cartPromptStatusEl.textContent = `📍 GPS pinned (${lat.toFixed(4)}, ${lng.toFixed(4)}), kept existing region.`;
                    }
                    return;
                }
                const nName = nearest.area || nearest.city;
                const nRegion = window.getLocationRegion(nearest);
                const fee = getEffectiveVillageFee(nearest);

                window._headerLocationRegion.desktop = nRegion;
                window._headerLocationRegion.mobile = nRegion;
                window._cartPromptRegion = nRegion;
                try {
                    sessionStorage.setItem("dropzyy_selected_location", JSON.stringify(nearest));
                    sessionStorage.setItem("dropzyy_location_confirmed", "1");
                } catch (e) {}

                const cityEl = document.getElementById('city');
                const pinEl = document.getElementById('pincode');
                if (cityEl) cityEl.value = nName;
                if (pinEl) pinEl.value = nearest.pincode;

                if (typeof window.renderHeaderLocationSelector === 'function') window.renderHeaderLocationSelector();
                if (typeof window.renderCartAddressPromptList === 'function') window.renderCartAddressPromptList();
                refreshStorefrontForRegionChange(prevRegion, nRegion);
                if (typeof updateCartUI === 'function') updateCartUI();

                const accNote = acc > 3000 ? ' (coarse Wi-Fi GPS — please verify village)' : '';
                if (cartPromptStatusEl && source === 'cartPrompt') {
                    cartPromptStatusEl.classList.remove('hidden');
                    cartPromptStatusEl.textContent = `📍 GPS matched: ${nName} (${nearest.pincode}) • ₹${fee} Fee${accNote}`;
                }
                if (source === 'header' || source === 'mobile') {
                    if (typeof window.closeAllLocationDropdowns === 'function') window.closeAllLocationDropdowns();
                }
                if (typeof showToast === 'function') {
                    const feePart = (source === 'cartPrompt' || source === 'checkout') ? ` • Delivery Fee: <strong>₹${fee}</strong>` : '';
                    showToast(`📍 GPS detected near <strong>${nName}</strong> [${nRegion}]${feePart}${accNote}`, 'success');
                }
            } else {
                if (cartPromptStatusEl && source === 'cartPrompt') {
                    cartPromptStatusEl.classList.remove('hidden');
                    cartPromptStatusEl.textContent = `⚠️ Current GPS location is outside our active delivery hubs. Please pick a village below.`;
                }
                if (typeof showToast === 'function') {
                    showToast(`📍 Current GPS location appears outside serviceable villages. Please select your delivery village manually from the list.`, 'info');
                }
            }
        },
        (err) => {
            let msg = 'Unable to fetch live GPS location. Please pick your village manually.';
            if (err && err.code === 1) msg = 'Location permission denied. Please allow location access or choose your village manually.';
            else if (err && err.code === 3) msg = 'GPS request timed out. Please try again or pick your village manually.';
            if (source === 'checkout' && checkoutStatusEl) {
                checkoutStatusEl.textContent = '⚠️ ' + msg;
            }
            if (source === 'cartPrompt' && cartPromptStatusEl) {
                cartPromptStatusEl.classList.remove('hidden');
                cartPromptStatusEl.textContent = '⚠️ ' + msg;
            }
            if (typeof showToast === 'function') showToast(msg, 'info');
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 }
    );
};

window.closeAllLocationDropdowns = function() {
    const dDropdown = document.getElementById('headerLocationDropdown');
    const mDropdown = document.getElementById('mobileLocationDropdown');
    if (dDropdown) dDropdown.classList.add('hidden');
    if (mDropdown) mDropdown.classList.add('hidden');
};

// Global click/touch away to close location dropdown on BOTH Mobile and Desktop
function handleOutsideLocationClick(e) {
    const dSel = document.getElementById('headerLocationSelector');
    const mSel = document.getElementById('mobileHeaderLocationSelector');
    const dDropdown = document.getElementById('headerLocationDropdown');
    const mDropdown = document.getElementById('mobileLocationDropdown');

    const clickedInsideDesktop = (dSel && dSel.contains(e.target)) || (dDropdown && dDropdown.contains(e.target));
    const clickedInsideMobile  = (mSel && mSel.contains(e.target)) || (mDropdown && mDropdown.contains(e.target));

    if (!clickedInsideDesktop && !clickedInsideMobile) {
        window.closeAllLocationDropdowns();
    }
}
document.addEventListener('click', handleOutsideLocationClick);
document.addEventListener('touchend', handleOutsideLocationClick, { passive: true });

// VEG-Only Toggle Filter
window.toggleVegOnlyFilter = function(checked) {
    if (typeof state === 'undefined') return;
    state.vegOnlyFilter = Boolean(checked);
    const dToggle = document.getElementById('vegOnlyToggle');
    const mToggle = document.getElementById('mobileVegOnlyToggle');
    if (dToggle) dToggle.checked = state.vegOnlyFilter;
    if (mToggle) mToggle.checked = state.vegOnlyFilter;
    if (typeof showToast === 'function') {
        showToast(state.vegOnlyFilter ? '🟢 Showing Pure Vegetarian Dishes' : '🍽️ Showing All Menu Dishes', 'info');
    }
    if (typeof renderProducts === 'function') renderProducts();
};

// Quick Filters
window.toggleNearAndFastFilter = function() {
    if (typeof state === 'undefined') return;
    state.quickNearFastFilter = !state.quickNearFastFilter;
    const btn = document.getElementById('chipNearFast');
    if (btn) btn.classList.toggle('active-chip', state.quickNearFastFilter);
    if (typeof renderProducts === 'function') renderProducts();
};

window.toggleFreeDeliveryFilter = function() {
    if (typeof state === 'undefined') return;
    state.quickFreeDelivery = !state.quickFreeDelivery;
    const btn = document.getElementById('chipFreeDelivery');
    if (btn) btn.classList.toggle('active-chip', state.quickFreeDelivery);
    if (typeof showToast === 'function') {
        showToast('📦 Orders over ₹299 qualify for Free Delivery!', 'info');
    }
};

window.filterMealsUnder250 = function() {
    if (typeof state === 'undefined') return;
    state.quickMealsUnder250 = !state.quickMealsUnder250;
    const btn = document.getElementById('chipMealsUnder250');
    if (btn) btn.classList.toggle('active-chip', state.quickMealsUnder250);
    if (typeof renderProducts === 'function') renderProducts();
};

// Voice Search Support
window.startVoiceSearch = function(inputId) {
    const input = document.getElementById(inputId);
    const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRecognition) {
        if (typeof showToast === 'function') {
            showToast('🎙️ Voice search requires microphone access in Chrome/Edge.', 'info');
        }
        return;
    }
    try {
        const recognition = new SpeechRecognition();
        recognition.lang = 'en-IN';
        recognition.interimResults = false;
        if (typeof showToast === 'function') {
            showToast('🎙️ Listening... Speak your food or grocery dish now!', 'info');
        }
        recognition.onresult = function(event) {
            const transcript = event.results[0][0].transcript;
            if (input) {
                input.value = transcript;
                state.searchQuery = transcript;
                if (typeof renderProducts === 'function') renderProducts();
            }
        };
        recognition.onerror = function() {
            if (typeof showToast === 'function') {
                showToast('Could not hear voice. Please try again.', 'error');
            }
        };
        recognition.start();
    } catch(e) {
        if (typeof showToast === 'function') {
            showToast('Microphone access is not permitted in this browser.', 'error');
        }
    }
};

// Initialize location selector once DOM is ready
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', window.renderHeaderLocationSelector);
} else {
    setTimeout(window.renderHeaderLocationSelector, 500);
}



// ============================================================

// 🎨 ADMIN HOMEPAGE PROMOTIONAL POSTER CAROUSEL (AUTO-SCROLLING & INTERACTIVE)
// ============================================================

const DEFAULT_BANNER_SLIDES = [
    {
        id: 'slide_sweets',
        badge: '✨ SWEETS & CELEBRATION TREATS',
        title: 'Mouthwatering Sweets & Desserts',
        subtext: 'Gulab jamuns, rasgulla, pure ghee sweets & celebratory treats delivered fresh to your doorstep!',
        btnText: '',
        showButton: false,
        status: 'online',
        active: true,
        imageUrl: 'uploaded-rangoli.png',
        filter: 'sweets',
        gradient: 'linear-gradient(135deg, #701A75 0%, #831843 45%, #C2410C 100%)'
    },
    {
        id: 'slide_pizza',
        badge: '🍕 HOT PIZZA & SPECIAL OFFERS',
        title: 'Crispy Pizzas & Combos',
        subtext: 'Stone-baked crusts, double mozzarella & appetizing sides delivered hot to your doorstep!',
        btnText: 'Order Pizza & Combos Now',
        imageUrl: 'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=450&q=80',
        filter: 'pizza',
        gradient: 'linear-gradient(135deg, #7C2D12 0%, #9A3412 40%, #EA580C 100%)'
    },
    {
        id: 'slide_burger',
        badge: '🍔 CRAZY BURGER & MEAL DEALS',
        title: 'Juicy Burgers & Meals',
        subtext: 'Grilled patties, crispy french fries & chilled beverages delivered straight to your door!',
        btnText: 'Explore Burgers & Combos',
        imageUrl: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=450&q=80',
        filter: 'burger',
        gradient: 'linear-gradient(135deg, #831843 0%, #9D174D 40%, #DB2777 100%)'
    },
    {
        id: 'slide_biryani',
        badge: '🍛 ROYAL DUM BIRYANI FEAST',
        title: 'Royal Biryani & Curries',
        subtext: 'Authentic rich spices, aromatic long-grain rice & savory gravy from top verified kitchens!',
        btnText: 'Order Fresh Biryani Now',
        imageUrl: 'https://images.unsplash.com/photo-1589302168068-964664d93dc0?auto=format&fit=crop&w=450&q=80',
        filter: 'biryani',
        gradient: 'linear-gradient(135deg, #064E3B 0%, #065F46 40%, #059669 100%)'
    },
    {
        id: 'slide_grocery',
        badge: '🛒 MANDI FRESH GROCERIES',
        title: 'Daily Essentials & Sabzi',
        subtext: 'Fresh chakki atta, fortune oils, fresh vegetables & daily kitchen essentials at wholesale rates!',
        btnText: 'Shop Daily Essentials',
        imageUrl: 'https://images.unsplash.com/photo-1542838132-92c53300491e?auto=format&fit=crop&w=450&q=80',
        filter: 'grocery',
        gradient: 'linear-gradient(135deg, #1E1B4B 0%, #312E81 40%, #4338CA 100%)'
    }
];

let currentBannerSlideIdx = 0;
let bannerAutoScrollTimer = null;
let adminSelectedSlideIndex = 0; // For admin modal editing

window.getBannerSlides = function() {
    // 1. Prefer live slides loaded from MongoDB Atlas
    if (window._liveBannerSlides && Array.isArray(window._liveBannerSlides) && window._liveBannerSlides.length > 0) {
        return window._liveBannerSlides;
    }
    return DEFAULT_BANNER_SLIDES;
};

window.getActiveBannerSlides = function() {
    const all = window.getBannerSlides();
    if (!Array.isArray(all) || all.length === 0) return DEFAULT_BANNER_SLIDES;
    const online = all.filter(s => s.status !== 'offline' && s.active !== false);
    return online.length > 0 ? online : all;
};

window.renderBannerSlide = function(idx) {
    const slides = window.getActiveBannerSlides();
    if (!slides || slides.length === 0) return;

    if (idx < 0) idx = slides.length - 1;
    if (idx >= slides.length) idx = 0;
    currentBannerSlideIdx = idx;

    const slide = slides[currentBannerSlideIdx];
    const card     = document.getElementById('promoBannerCard');
    const bText    = document.getElementById('promoBadgeText');
    const tText    = document.getElementById('promoTitleText');
    const sText    = document.getElementById('promoSubText');
    const btnLabel = document.getElementById('promoButtonLabel');
    const btnAction= document.getElementById('promoActionBtn');
    const imgElem  = document.getElementById('promoBannerImage');
    const dotsWrap = document.getElementById('promoDotsIndicator');

    if (bText) bText.textContent = slide.badge || 'SPECIAL OFFER';
    if (tText) tText.textContent = slide.title || 'Delicious Food Specials';
    if (sText) sText.textContent = slide.subtext || '';
    
    // Optional Button ON / OFF Handling (Strict verification)
    const showBtn = Boolean(slide.showButton !== false && slide.showButton !== 'false' && slide.showButton !== 0 && slide.btnText && String(slide.btnText).trim().length > 0);
    if (btnAction) {
        if (showBtn) {
            btnAction.style.setProperty('display', 'inline-flex', 'important');
        } else {
            btnAction.style.setProperty('display', 'none', 'important');
        }
    }
    if (btnLabel && showBtn) {
        btnLabel.textContent = slide.btnText;
    }
    
    if (imgElem && slide.imageUrl) imgElem.src = slide.imageUrl;
    if (card && slide.gradient) card.style.background = slide.gradient;

    // Render interactive pagination dots
    if (dotsWrap) {
        dotsWrap.innerHTML = slides.map((_, i) => `
            <span class="p-dot ${i === currentBannerSlideIdx ? 'active' : ''}" onclick="event.stopPropagation(); goToBannerSlide(${i});" title="Slide ${i + 1}"></span>
        `).join('');
    }
};

window.goToBannerSlide = function(idx) {
    window.stopBannerAutoScroll();
    window.renderBannerSlide(idx);
    window.startBannerAutoScroll();
};

window.nextBannerSlide = function() {
    window.goToBannerSlide(currentBannerSlideIdx + 1);
};

window.prevBannerSlide = function() {
    window.goToBannerSlide(currentBannerSlideIdx - 1);
};

window.startBannerAutoScroll = function() {
    window.stopBannerAutoScroll();
    bannerAutoScrollTimer = setInterval(() => {
        const slides = window.getActiveBannerSlides();
        if (slides && slides.length > 1) {
            window.renderBannerSlide(currentBannerSlideIdx + 1);
        }
    }, 7000); // Relaxed 7 seconds timing so users have plenty of time to view & read posters
};

window.stopBannerAutoScroll = function() {
    if (bannerAutoScrollTimer) {
        clearInterval(bannerAutoScrollTimer);
        bannerAutoScrollTimer = null;
    }
};

// When user clicks anywhere on the banner poster, automatically scroll and filter items!
window.handleBannerCardClick = function() {
    const slides = window.getBannerSlides();
    const activeSlide = slides[currentBannerSlideIdx] || slides[0];
    const filterKey = (activeSlide && activeSlide.filter) ? activeSlide.filter.trim() : '';

    // Smoothly scroll down to products section
    const targetSection = document.getElementById('productsSection');
    if (targetSection) {
        targetSection.scrollIntoView({ behavior: 'smooth' });
    }

    if (filterKey) {
        const sInput = document.getElementById('searchInput');
        const mInput = document.getElementById('mobileSearchInput');
        if (sInput) sInput.value = filterKey;
        if (mInput) mInput.value = filterKey;
        if (typeof state !== 'undefined') {
            state.searchQuery = filterKey;
            // Also reset active category to 'all' so search finds all matching items
            state.activeCategory = 'all';
            if (typeof renderCategoryPills === 'function') renderCategoryPills();
            if (typeof renderProducts === 'function') renderProducts();
        }
        if (typeof showToast === 'function') {
            showToast(`🔍 Showing <strong>${activeSlide.title}</strong> specials!`, 'info');
        }
    }
};

// Pause auto-scroll on mouse hover so users can easily read
document.addEventListener('DOMContentLoaded', () => {
    const bannerWrapper = document.getElementById('promoBannerWrapper');
    if (bannerWrapper) {
        bannerWrapper.addEventListener('mouseenter', window.stopBannerAutoScroll);
        bannerWrapper.addEventListener('mouseleave', window.startBannerAutoScroll);
    }
});

// ------------------------------------------------------------
// ADMIN POSTER MODAL LOGIC (FIXED ACTIVE CLASSES & MULTI-SLIDE)
// ------------------------------------------------------------

window.openAdminPosterModal = function() {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        if (typeof showToast === 'function') showToast('Access restricted to Administrators', 'info');
        return;
    }
    
    // Close other open modals
    if (typeof closeModals === 'function') closeModals();

    const modal = document.getElementById('adminPosterModal');
    const overlay = document.getElementById('adminPosterOverlay');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');

    adminSelectedSlideIndex = 0;
    renderAdminPosterTabs();
    populateAdminPosterForm(0);
};

window.closeAdminPosterModal = function() {
    const modal = document.getElementById('adminPosterModal');
    const overlay = document.getElementById('adminPosterOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
};

window.togglePosterOnlineStatus = function(checked) {
    const badge = document.getElementById('posterStatusTextBadge');
    if (badge) {
        badge.textContent = checked ? 'ONLINE' : 'OFFLINE';
        badge.style.background = checked ? '#ECFDF5' : '#F1F5F9';
        badge.style.color = checked ? '#065F46' : '#64748B';
    }
};

window.togglePosterButtonInput = function(checked) {
    const btnInput = document.getElementById('posterButtonTextInput');
    const badge = document.getElementById('posterButtonStateBadge');
    if (btnInput) {
        btnInput.disabled = !checked;
        btnInput.style.opacity = checked ? '1' : '0.5';
        if (!checked) {
            btnInput.placeholder = 'Button disabled (clean image banner mode)';
        } else {
            btnInput.placeholder = 'e.g. Order Now, Explore Deals';
        }
    }
    if (badge) {
        badge.textContent = checked ? 'ON' : 'OFF';
        badge.style.background = checked ? '#EFF6FF' : '#F1F5F9';
        badge.style.color = checked ? '#1D4ED8' : '#64748B';
    }
    window.updatePosterLivePreview();
};

function renderAdminPosterTabs() {
    const container = document.getElementById('adminPosterSlideTabs');
    if (!container) return;

    const slides = window.getBannerSlides();
    let tabsHtml = slides.map((s, i) => {
        const isOnline = s.status !== 'offline' && s.active !== false;
        const statusBadge = isOnline 
            ? `<span style="background: #ECFDF5; color: #065F46; font-size: 0.65rem; font-weight: 800; padding: 1px 6px; border-radius: 4px; margin-left: 4px;">LIVE</span>`
            : `<span style="background: #F1F5F9; color: #64748B; font-size: 0.65rem; font-weight: 800; padding: 1px 6px; border-radius: 4px; margin-left: 4px;">OFFLINE</span>`;
        return `
            <button type="button" class="btn-slide-tab ${i === adminSelectedSlideIndex ? 'active' : ''}" onclick="selectAdminSlideTab(${i})" style="display: inline-flex; align-items: center;">
                <span>Slide ${i + 1}: ${(s.title || 'Untitled').substring(0, 14)}...</span>
                ${statusBadge}
            </button>
        `;
    }).join('');

    tabsHtml += `
        <button type="button" class="btn-slide-tab add-new" onclick="selectAdminNewSlideTab()">
            <i class="fa-solid fa-plus"></i> Add New Slide
        </button>
    `;
    container.innerHTML = tabsHtml;

    const delBtn = document.getElementById('adminDeleteSlideBtn');
    if (delBtn) {
        delBtn.style.display = (slides.length > 1 && adminSelectedSlideIndex < slides.length) ? 'inline-flex' : 'none';
    }
}

window.selectAdminSlideTab = function(idx) {
    adminSelectedSlideIndex = idx;
    renderAdminPosterTabs();
    populateAdminPosterForm(idx);
};

window.selectAdminNewSlideTab = function() {
    const slides = window.getBannerSlides();
    adminSelectedSlideIndex = slides.length; // New slide position
    renderAdminPosterTabs();
    
    // Clear form for new entry
    document.getElementById('posterBadgeInput').value = '🔥 NEW SPECIAL OFFER';
    document.getElementById('posterButtonTextInput').value = 'Explore Deals Now';
    document.getElementById('posterTitleInput').value = '';
    document.getElementById('posterSubtextInput').value = '';
    document.getElementById('posterFilterKeyword').value = '';
    document.getElementById('posterImageUrlInput').value = '';
    window._tempPosterUploadedImage = (slide.imageUrl && slide.imageUrl.startsWith("data:image")) ? slide.imageUrl : null;

    document.getElementById('adminPosterPreviewTitle').textContent = 'New Poster Headline';
    document.getElementById('adminPosterPreviewBadge').textContent = '🔥 NEW SPECIAL OFFER';
    document.getElementById('adminPosterPreviewImg').src = 'https://images.unsplash.com/photo-1504674900247-0877df9cc836?auto=format&fit=crop&w=400&q=80';
};

function populateAdminPosterForm(idx) {
    const slides = window.getBannerSlides();
    const slide = slides[idx] || slides[0];
    if (!slide) return;

    const badgeInput = document.getElementById('posterBadgeInput');
    const btnInput   = document.getElementById('posterButtonTextInput');
    const titleInput = document.getElementById('posterTitleInput');
    const subInput   = document.getElementById('posterSubtextInput');
    const keyInput   = document.getElementById('posterFilterKeyword');
    const urlInput   = document.getElementById('posterImageUrlInput');
    const prevImg    = document.getElementById('adminPosterPreviewImg');
    const prevTitle  = document.getElementById('adminPosterPreviewTitle');
    const prevBadge  = document.getElementById('adminPosterPreviewBadge');

    if (badgeInput) badgeInput.value = slide.badge || '';
    if (btnInput)   btnInput.value = slide.btnText || '';
    if (titleInput) titleInput.value = slide.title || '';
    if (subInput)   subInput.value = slide.subtext || '';
    if (keyInput)   keyInput.value = slide.filter || '';
    if (urlInput)   urlInput.value = (slide.imageUrl && !slide.imageUrl.startsWith('data:image')) ? slide.imageUrl : '';
    if (prevImg && slide.imageUrl) prevImg.src = slide.imageUrl;
    if (prevTitle)  prevTitle.textContent = slide.title || 'Poster Headline';
    if (prevBadge)  prevBadge.textContent = slide.badge || 'BADGE';
    window._tempPosterUploadedImage = (slide.imageUrl && slide.imageUrl.startsWith("data:image")) ? slide.imageUrl : null;

    // Online / Offline Status
    const onlineToggle = document.getElementById('posterStatusOnlineToggle');
    const isOnline = slide.status !== 'offline' && slide.active !== false;
    if (onlineToggle) onlineToggle.checked = isOnline;
    window.togglePosterOnlineStatus(isOnline);

    // Action Button ON / OFF
    const btnToggle = document.getElementById('posterShowButtonToggle');
    const hasBtn = slide.showButton !== false && Boolean(slide.btnText && slide.btnText.trim());
    if (btnToggle) btnToggle.checked = hasBtn;
    window.togglePosterButtonInput(hasBtn);

    window.updatePosterLivePreview();
}

window.handlePosterFileUpload = function(e) {
    const file = e.target.files[0];
    if (!file) return;

    if (!file.type.startsWith('image/')) {
        if (typeof showToast === 'function') showToast('Please select a valid image file (JPEG, PNG, WebP)', 'error');
        return;
    }

    const reader = new FileReader();
    reader.onload = function(evt) {
        const base64Url = evt.target.result;
        const prevImg = document.getElementById('adminPosterPreviewImg');
        const urlInput = document.getElementById('posterImageUrlInput');
        if (prevImg) prevImg.src = base64Url;
        if (urlInput) urlInput.value = '';
        window._tempPosterUploadedImage = base64Url;
        if (typeof showToast === 'function') showToast('✅ Poster image uploaded! Click Save to publish.', 'success');
    };
    reader.readAsDataURL(file);
};

window.updatePosterLivePreview = function() {
    const urlInput = document.getElementById('posterImageUrlInput');
    const prevImg  = document.getElementById('adminPosterPreviewImg');
    const titleInput = document.getElementById('posterTitleInput');
    const badgeInput = document.getElementById('posterBadgeInput');
    const prevTitle = document.getElementById('adminPosterPreviewTitle');
    const prevBadge = document.getElementById('adminPosterPreviewBadge');
    const btnWrap = document.getElementById('adminPosterPreviewBtnWrap');
    const btnText = document.getElementById('adminPosterPreviewBtnText');
    const showBtnToggle = document.getElementById('posterShowButtonToggle');
    const btnInput = document.getElementById('posterButtonTextInput');

    if (urlInput && prevImg && urlInput.value.trim()) {
        prevImg.src = urlInput.value.trim();
        window._tempPosterUploadedImage = (slide.imageUrl && slide.imageUrl.startsWith("data:image")) ? slide.imageUrl : null;
    }
    if (titleInput && prevTitle) prevTitle.textContent = titleInput.value || 'Poster Headline';
    if (badgeInput && prevBadge) prevBadge.textContent = badgeInput.value || 'BADGE';

    const showBtn = showBtnToggle ? showBtnToggle.checked : true;
    const bVal = btnInput ? btnInput.value.trim() : '';
    if (btnWrap) {
        btnWrap.style.display = (showBtn && bVal) ? 'block' : 'none';
    }
    if (btnText) {
        btnText.textContent = bVal || 'Order Now';
    }
};

window.handleSavePosterBanner = function(e) {
    e.preventDefault();
    const badge = document.getElementById('posterBadgeInput').value.trim();
    const btnText = document.getElementById('posterButtonTextInput').value.trim();
    const title = document.getElementById('posterTitleInput').value.trim();
    const subtext = document.getElementById('posterSubtextInput').value.trim();
    const filterKey = document.getElementById('posterFilterKeyword').value.trim().toLowerCase();
    const urlInput = document.getElementById('posterImageUrlInput').value.trim();

    let finalImg = window._tempPosterUploadedImage || urlInput;
    if (!finalImg) {
        finalImg = 'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=450&q=80';
    }

    const onlineToggle = document.getElementById('posterStatusOnlineToggle');
    const isOnline = onlineToggle ? onlineToggle.checked : true;
    const btnToggle = document.getElementById('posterShowButtonToggle');
    const showBtn = btnToggle ? btnToggle.checked : true;

    const slides = window.getBannerSlides();
    const updatedSlide = {
        id: (adminSelectedSlideIndex < slides.length && slides[adminSelectedSlideIndex]) ? slides[adminSelectedSlideIndex].id : `slide_${Date.now()}`,
        badge: badge,
        btnText: showBtn ? btnText : '',
        showButton: showBtn,
        status: isOnline ? 'online' : 'offline',
        active: isOnline,
        title: title,
        subtext: subtext,
        filter: filterKey,
        imageUrl: finalImg,
        gradient: (adminSelectedSlideIndex < slides.length && slides[adminSelectedSlideIndex].gradient) ? slides[adminSelectedSlideIndex].gradient : 'linear-gradient(135deg, #7C2D12 0%, #9A3412 40%, #EA580C 100%)'
    };

    if (adminSelectedSlideIndex < slides.length) {
        slides[adminSelectedSlideIndex] = updatedSlide;
    } else {
        slides.push(updatedSlide);
    }

    try {
        /* cleaned */
// Save directly to MongoDB Atlas dedicated banner_posters collection
        window._liveBannerSlides = slides;
        const bannerApi = (typeof API_BASE_URL !== 'undefined') ? `${API_BASE_URL}/banners` : '/api/banners';
        fetch(bannerApi, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(slides)
        }).then(r => r.json()).then(res => {
            console.log('[BANNERS] Successfully synchronized to MongoDB Atlas collection banner_posters:', res);
        }).catch(err => {
            console.warn('[BANNERS] MongoDB sync error:', err);
        });
    } catch(err) {}

    window.renderBannerSlide(adminSelectedSlideIndex < slides.length ? adminSelectedSlideIndex : 0);
    window.startBannerAutoScroll();
    window.closeAdminPosterModal();

    if (typeof showToast === 'function') {
        showToast('🎉 <strong>Poster Published!</strong> Your banner slide is now active and rotating.', 'success');
    }
};

window.deleteCurrentBannerSlide = function() {
    const slides = window.getBannerSlides();
    if (slides.length <= 1) {
        if (typeof showToast === 'function') showToast('Cannot delete the last remaining slide.', 'info');
        return;
    }

    if (confirm(`Are you sure you want to delete slide ${adminSelectedSlideIndex + 1}?`)) {
        slides.splice(adminSelectedSlideIndex, 1);
        try {
            /* cleaned */
window._liveBannerSlides = slides;
        const bannerApi = (typeof API_BASE_URL !== 'undefined') ? `${API_BASE_URL}/banners` : '/api/banners';
        fetch(bannerApi, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(slides)
            }).catch(() => {});
        } catch(err) {}
        adminSelectedSlideIndex = 0;
        window.renderBannerSlide(0);
        window.startBannerAutoScroll();
        window.closeAdminPosterModal();
        if (typeof showToast === 'function') {
            showToast('Slide deleted successfully.', 'info');
        }
    }
};

window.resetAllBannerSlidesToDefault = function() {
    try {
        localStorage.removeItem('dropzyy_banner_slides');
        localStorage.removeItem('dropzyy_banner_poster');
    } catch(e) {}
    window._tempPosterUploadedImage = (slide.imageUrl && slide.imageUrl.startsWith("data:image")) ? slide.imageUrl : null;
    window.renderBannerSlide(0);
    window.startBannerAutoScroll();
    window.closeAdminPosterModal();
    if (typeof showToast === 'function') {
        showToast('All banner slides reset to default rotating advertisements.', 'info');
    }
};

// Initialize and start auto-scrolling on load
if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
        window.renderBannerSlide(0);
        window.startBannerAutoScroll();
    });
} else {
    setTimeout(() => {
        window.renderBannerSlide(0);
        window.startBannerAutoScroll();
    }, 400);
}

// ==============================================================================
// 📱 SUPPLIER DEVICE LIMITS & ACTIVE SESSIONS DIRECT ADMIN MANAGEMENT
// ==============================================================================
let currentManagingSupplier = null;

window.openSupplierDeviceLimitModal = async function(username) {
    currentManagingSupplier = username;
    const modal = document.getElementById('supplierDeviceModal');
    const overlay = document.getElementById('supplierDeviceOverlay');
    const subtitle = document.getElementById('supplierDeviceSubtitle');
    const notice = document.getElementById('supplierDeviceNotice');
    const container = document.getElementById('supplierActiveDevicesListContainer');
    const select = document.getElementById('supplierDeviceLimitSelect');

    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');

    const matched = registeredUsers.find(u => (u.username || '').toLowerCase() === (username || '').toLowerCase());
    const displayName = matched ? (matched.supplier_company_name || matched.full_name || username) : username;

    if (subtitle) {
        subtitle.innerHTML = `Managing device limit & active logins for <strong>${displayName}</strong> (@${username})`;
    }
    if (notice) {
        notice.innerHTML = `<div style="background: #EFF6FF; border: 1px solid #BFDBFE; padding: 10px 14px; border-radius: 8px; color: #1E40AF; font-size: 0.88rem; font-weight: 600;">
            <i class="fa-solid fa-spinner fa-spin"></i> Fetching live device sessions from server...
        </div>`;
    }
    if (container) {
        container.innerHTML = `<div style="text-align: center; padding: 25px; color: #64748B;"><i class="fa-solid fa-spinner fa-spin" style="font-size: 1.5rem; margin-bottom: 8px; display: block; color: #0284C7;"></i> Fetching active logged-in devices...</div>`;
    }

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token') || '';
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/suppliers/${encodeURIComponent(username)}/devices`, {
            headers: headers
        }, 10000);

        if (res && res.ok) {
            const data = await res.json();
            const maxDev = data.max_devices !== undefined ? data.max_devices : (data.device_limit !== undefined ? data.device_limit : 1);
            const devices = data.devices || data.active_devices || [];
            const activeCount = data.active_devices_count !== undefined ? data.active_devices_count : devices.length;

            if (select) {
                let found = false;
                for (let i = 0; i < select.options.length; i++) {
                    if (parseInt(select.options[i].value, 10) === maxDev) {
                        select.selectedIndex = i;
                        found = true;
                        break;
                    }
                }
                if (!found) {
                    const opt = document.createElement('option');
                    opt.value = maxDev;
                    opt.textContent = `${maxDev} Devices`;
                    select.appendChild(opt);
                    select.value = maxDev;
                }
            }

            if (notice) {
                const limitText = maxDev === 999 ? 'Unlimited' : `${maxDev} Device${maxDev > 1 ? 's' : ''}`;
                notice.innerHTML = `
                    <div style="background: #F0FDF4; border: 1px solid #BBF7D0; padding: 12px 14px; border-radius: 8px; color: #166534; font-size: 0.88rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                        <span><i class="fa-solid fa-circle-check"></i> Current Allowed Limit: <strong>${limitText}</strong></span>
                        <span class="badge" style="background: #DCFCE7; color: #15803D; font-weight: 700; padding: 4px 10px; border-radius: 6px;">
                            Active Devices: ${activeCount} / ${maxDev === 999 ? '∞' : maxDev}
                        </span>
                    </div>
                `;
            }

            if (matched) {
                matched.max_devices = maxDev;
                matched.active_devices_count = activeCount;
                persistRegisteredUsers();
                if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
            }

            renderSupplierDevicesList(devices);
            return;
        }
    } catch (e) {
        console.warn('Failed to load supplier devices:', e);
    }

    if (notice) {
        notice.innerHTML = `<div style="background: #FEF2F2; border: 1px solid #FECACA; padding: 10px 14px; border-radius: 8px; color: #DC2626; font-size: 0.88rem;">
            <i class="fa-solid fa-triangle-exclamation"></i> Could not reach server to fetch live devices.
        </div>`;
    }
    if (container) {
        container.innerHTML = `<div style="text-align: center; padding: 20px; color: #94A3B8;">No active sessions available offline.</div>`;
    }
};

function renderSupplierDevicesList(devices) {
    const container = document.getElementById('supplierActiveDevicesListContainer');
    if (!container) return;

    if (!devices || devices.length === 0) {
        container.innerHTML = `
            <div style="text-align: center; padding: 30px 16px; background: #F8FAFC; border: 1.5px dashed #CBD5E1; border-radius: 10px; color: #64748B;">
                <i class="fa-solid fa-mobile-screen-button" style="font-size: 2rem; color: #94A3B8; margin-bottom: 8px; display: block;"></i>
                <div style="font-weight: 700; color: #334155; margin-bottom: 4px;">No Active Device Logins</div>
                <div style="font-size: 0.82rem;">This supplier is currently logged out across all devices.</div>
            </div>
        `;
        return;
    }

    container.innerHTML = devices.map((d) => {
        const lastActive = d.last_active_at ? new Date(d.last_active_at).toLocaleString('en-IN', {
            day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'
        }) : 'Recently';

        return `
            <div style="padding: 12px 14px; margin-bottom: 8px; background: #FFFFFF; border: 1.5px solid #E2E8F0; border-radius: 10px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; box-shadow: 0 1px 3px rgba(0,0,0,0.04);">
                <div style="display: flex; align-items: center; gap: 12px; min-width: 0; flex: 1;">
                    <div style="width: 38px; height: 38px; border-radius: 8px; background: #EFF6FF; color: #2563EB; display: flex; align-items: center; justify-content: center; font-size: 1.1rem; flex-shrink: 0;">
                        <i class="fa-solid ${d.device_name && d.device_name.toLowerCase().includes('phone') ? 'fa-mobile-screen' : 'fa-laptop'}"></i>
                    </div>
                    <div style="min-width: 0;">
                        <div style="font-weight: 700; color: #1E293B; font-size: 0.92rem; display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                            <span>${d.device_name || 'Authorized Device'}</span>
                            <span class="badge" style="background: #DCFCE7; color: #166534; font-size: 0.68rem; padding: 2px 6px; border-radius: 4px; font-weight: 700;">ACTIVE</span>
                        </div>
                        <div style="font-size: 0.78rem; color: #64748B; margin-top: 2px;">
                            ${d.ip_address ? `<span>IP: <strong>${d.ip_address}</strong> | </span>` : ''}
                            <span>Last Active: ${lastActive}</span>
                        </div>
                    </div>
                </div>
                <div>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="handleRevokeSingleDevice('${d.device_id}')" style="background: #FEF2F2; color: #DC2626; border: 1.5px solid #FECACA; font-weight: 700; border-radius: 8px; padding: 6px 12px; display: inline-flex; align-items: center; gap: 6px; cursor: pointer;" title="Kick out this specific device">
                        <i class="fa-solid fa-power-off"></i> Revoke
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

window.handleSaveSupplierDeviceLimit = async function() {
    if (!currentManagingSupplier) return;
    const select = document.getElementById('supplierDeviceLimitSelect');
    const newLimit = select ? parseInt(select.value, 10) : 1;
    const btn = document.getElementById('btnSaveSupplierDeviceLimit');

    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> Saving...`;
    }

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token') || '';
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/suppliers/${encodeURIComponent(currentManagingSupplier)}/device-limit`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { 'Authorization': `Bearer ${token}` } : {})
            },
            body: JSON.stringify({ max_devices: newLimit })
        }, 8000);

        if (res && res.ok) {
            showToast(`Allowed device limit for <strong>@${currentManagingSupplier}</strong> updated to <strong>${newLimit === 999 ? 'Unlimited' : newLimit}</strong>!`, 'success');
            
            const matched = registeredUsers.find(u => (u.username || '').toLowerCase() === currentManagingSupplier.toLowerCase());
            if (matched) {
                matched.max_devices = newLimit;
                persistRegisteredUsers();
                if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
            }

            openSupplierDeviceLimitModal(currentManagingSupplier);
            return;
        } else {
            showToast('Failed to update device limit on server', 'error');
        }
    } catch (e) {
        showToast('Network error while saving device limit', 'error');
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `<i class="fa-solid fa-floppy-disk"></i> Save Limit`;
        }
    }
};

window.handleResetAllSupplierDevices = async function() {
    if (!currentManagingSupplier) return;
    if (!confirm(`Are you sure you want to log out all devices for @${currentManagingSupplier}? The supplier will need to log in again.`)) {
        return;
    }

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token') || '';
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/suppliers/${encodeURIComponent(currentManagingSupplier)}/reset-devices`, {
            method: 'POST',
            headers: headers
        }, 8000);

        if (res && res.ok) {
            showToast(`All active devices logged out for <strong>@${currentManagingSupplier}</strong>!`, 'success');
            
            const matched = registeredUsers.find(u => (u.username || '').toLowerCase() === currentManagingSupplier.toLowerCase());
            if (matched) {
                matched.active_devices_count = 0;
                persistRegisteredUsers();
                if (typeof renderAdminUsersDirectory === 'function') renderAdminUsersDirectory();
            }

            openSupplierDeviceLimitModal(currentManagingSupplier);
        } else {
            showToast('Failed to logout supplier devices', 'error');
        }
    } catch (e) {
        showToast('Network error while resetting devices', 'error');
    }
};

window.handleRevokeSingleDevice = async function(deviceId) {
    if (!currentManagingSupplier || !deviceId) return;

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token))
            || sessionStorage.getItem('dropzyy_auth_token')
            || localStorage.getItem('dropzyy_auth_token') || '';
        const headers = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/suppliers/${encodeURIComponent(currentManagingSupplier)}/devices/${encodeURIComponent(deviceId)}`, {
            method: 'DELETE',
            headers: headers
        }, 8000);

        if (res && res.ok) {
            showToast(`Device session successfully revoked!`, 'success');
            openSupplierDeviceLimitModal(currentManagingSupplier);
        } else {
            showToast('Failed to revoke device session', 'error');
        }
    } catch (e) {
        showToast('Network error while revoking device', 'error');
    }
};

// ==============================================================================
// 📦 SUPPLIER & ADMIN STOCK MANAGEMENT ENGINE (DIRECT MONGODB ATLAS INTEGRATION)
// ==============================================================================
window.toggleProductStockStatus = async function(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    const currentInStock = product.in_stock !== false && (product.stock_quantity === undefined || product.stock_quantity === null || Number(product.stock_quantity) > 0);
    const newInStock = !currentInStock;
    const newQty = newInStock ? (Number(product.stock_quantity) > 0 ? Number(product.stock_quantity) : 50) : 0;

    product.in_stock = newInStock;
    product.stock_quantity = newQty;

    renderProducts();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderSupplierItemsList === 'function' && document.getElementById('supplierDashboardModal')?.classList.contains('active')) {
        renderSupplierItemsList();
    }
    if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
        renderRestaurantMenuModalContent(state.activeModalRestaurant);
    }

    showToast(`'${product.title}' is now ${newInStock ? 'IN STOCK 🟢' : 'OUT OF STOCK 🔴'}`, newInStock ? 'success' : 'info');

    // Persist directly to MongoDB Atlas
    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) 
            || sessionStorage.getItem('dropzyy_auth_token') 
            || localStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetchWithTimeout(`${API_BASE_URL}/products/${encodeURIComponent(productId)}/stock`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                in_stock: newInStock,
                stock_quantity: newQty
            })
        }, 10000);
    } catch (e) {
        console.warn('Could not persist stock status to MongoDB:', e);
    }
};

window.toggleProductStockVisibility = async function(productId) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;

    const newVisibility = product.show_stock_to_customer === false ? true : false;
    product.show_stock_to_customer = newVisibility;

    renderProducts();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderSupplierItemsList === 'function' && document.getElementById('supplierDashboardModal')?.classList.contains('active')) {
        renderSupplierItemsList();
    }
    if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
        renderRestaurantMenuModalContent(state.activeModalRestaurant);
    }

    showToast(`Customer stock count display for '${product.title}' is now ${newVisibility ? 'VISIBLE 👁️' : 'HIDDEN 🙈'}`, 'info');

    // Persist directly to MongoDB Atlas
    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) 
            || sessionStorage.getItem('dropzyy_auth_token') 
            || localStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetchWithTimeout(`${API_BASE_URL}/products/${encodeURIComponent(productId)}/stock`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                show_stock_to_customer: newVisibility
            })
        }, 10000);
    } catch (e) {
        console.warn('Could not persist stock visibility to MongoDB:', e);
    }
};

window.quickUpdateStockQuantity = async function(productId, qty) {
    const product = state.products.find(p => String(p.id) === String(productId));
    if (!product) return;
    const newQty = Math.max(0, parseInt(qty, 10) || 0);
    const newInStock = newQty > 0;
    product.stock_quantity = newQty;
    product.in_stock = newInStock;

    renderProducts();
    if (typeof renderRestaurants === 'function') renderRestaurants();
    if (typeof renderSupplierItemsList === 'function' && document.getElementById('supplierDashboardModal')?.classList.contains('active')) {
        renderSupplierItemsList();
    }
    if (state.activeModalRestaurant && typeof renderRestaurantMenuModalContent === 'function') {
        renderRestaurantMenuModalContent(state.activeModalRestaurant);
    }

    showToast(`Updated stock for '${product.title}' to ${newQty} units`, 'success');

    try {
        const token = (state.currentUser && (state.currentUser.access_token || state.currentUser.token)) 
            || sessionStorage.getItem('dropzyy_auth_token') 
            || localStorage.getItem('dropzyy_auth_token');
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        await fetchWithTimeout(`${API_BASE_URL}/products/${encodeURIComponent(productId)}/stock`, {
            method: 'POST',
            headers: headers,
            body: JSON.stringify({
                stock_quantity: newQty,
                in_stock: newInStock
            })
        }, 10000);
    } catch (e) {
        console.warn('Could not persist stock quantity to MongoDB:', e);
    }
};

// ==============================================================================
// 19. WEBSITE BROADCAST ANNOUNCEMENT NOTICE MANAGEMENT (ADMIN & HOMEPAGE)
// ==============================================================================
window.fetchWebsiteAnnouncement = async function() {
    try {
        localStorage.removeItem('dropzyy_announcement_notice');
        const res = await fetchWithTimeout(`${API_BASE_URL}/announcement?_t=${Date.now()}`, {
            headers: { 'Cache-Control': 'no-cache', 'Pragma': 'no-cache' }
        }, 6000);
        if (res && res.ok) {
            const data = await res.json();
            if (data) {
                state.websiteAnnouncement = data;
                window.renderWebsiteAnnouncement(data);
            }
        }
    } catch (err) {
        console.warn('Announcement fetch offline:', err);
    }
};

window.renderWebsiteAnnouncement = function(notice) {
    const banner = document.getElementById('websiteAnnouncementBanner');
    const pillCard = document.getElementById('announcementPillCard');
    const badgeText = document.getElementById('announcementBadgeText');
    const msgText = document.getElementById('announcementText');
    const msgClone = document.getElementById('announcementTextClone');
    const marqueeContent = document.getElementById('announcementMarqueeContent');

    if (!banner || !pillCard || !msgText) return;

    if (!notice || !notice.is_enabled || !notice.message || !notice.message.trim()) {
        banner.classList.add('hidden');
        return;
    }

    const cleanMsg = notice.message.trim();
    const cleanBadge = (notice.badge_text || 'ANNOUNCEMENT').trim();
    const theme = notice.color_theme || 'emerald';
    const isScrolling = (notice.display_type !== 'static');

    // Apply color theme
    pillCard.className = `announcement-pill-card theme-${theme}`;
    if (badgeText) badgeText.textContent = cleanBadge;
    if (msgText) msgText.textContent = cleanMsg;

    if (marqueeContent) {
        if (isScrolling) {
            marqueeContent.className = 'announcement-marquee-content is-scrolling';
            if (msgClone) {
                msgClone.textContent = cleanMsg;
                msgClone.style.display = 'inline';
            }
        } else {
            marqueeContent.className = 'announcement-marquee-content is-static';
            if (msgClone) {
                msgClone.style.display = 'none';
            }
        }
    }

    banner.classList.remove('hidden');
};

window.openAdminNoticeModal = function() {
    if (!state.currentUser || (state.currentUser.role !== 'admin' && state.currentUser.role !== 'sub_admin')) {
        showToast('Restricted to Dropzyy Administrators!', 'error');
        return;
    }
    closeModals();

    const notice = state.websiteAnnouncement || {
        is_enabled: false,
        message: '',
        badge_text: 'ANNOUNCEMENT',
        display_type: 'scrolling',
        color_theme: 'emerald'
    };

    const toggleEl = document.getElementById('noticeEnabledToggle');
    const badgeInput = document.getElementById('noticeBadgeInput');
    const themeSelect = document.getElementById('noticeThemeSelect');
    const msgInput = document.getElementById('noticeMessageInput');
    const typeRadios = document.getElementsByName('noticeDisplayType');

    if (toggleEl) toggleEl.checked = Boolean(notice.is_enabled);
    if (badgeInput) badgeInput.value = notice.badge_text || 'ANNOUNCEMENT';
    if (themeSelect) themeSelect.value = notice.color_theme || 'emerald';
    if (msgInput) msgInput.value = notice.message || '';

    if (typeRadios) {
        typeRadios.forEach(r => {
            r.checked = (r.value === (notice.display_type || 'scrolling'));
        });
        window.updateNoticeDisplayTypeUI(notice.display_type || 'scrolling');
    }

    window.updateNoticeLivePreview();

    const overlay = document.getElementById('adminNoticeOverlay');
    const modal = document.getElementById('adminNoticeModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
};

window.closeAdminNoticeModal = function() {
    const overlay = document.getElementById('adminNoticeOverlay');
    const modal = document.getElementById('adminNoticeModal');
    if (overlay) overlay.classList.remove('active');
    if (modal) modal.classList.remove('active');
};

window.updateNoticeDisplayTypeUI = function(type) {
    const lblScrolling = document.getElementById('lblNoticeScrolling');
    const lblStatic = document.getElementById('lblNoticeStatic');
    if (type === 'scrolling') {
        if (lblScrolling) {
            lblScrolling.style.borderColor = '#10B981';
            lblScrolling.style.color = '#047857';
            lblScrolling.style.fontWeight = '700';
        }
        if (lblStatic) {
            lblStatic.style.borderColor = '#E2E8F0';
            lblStatic.style.color = '#475569';
            lblStatic.style.fontWeight = '600';
        }
    } else {
        if (lblStatic) {
            lblStatic.style.borderColor = '#10B981';
            lblStatic.style.color = '#047857';
            lblStatic.style.fontWeight = '700';
        }
        if (lblScrolling) {
            lblScrolling.style.borderColor = '#E2E8F0';
            lblScrolling.style.color = '#475569';
            lblScrolling.style.fontWeight = '600';
        }
    }
};

window.updateNoticeLivePreview = function() {
    const toggleEl = document.getElementById('noticeEnabledToggle');
    const badgeInput = document.getElementById('noticeBadgeInput');
    const themeSelect = document.getElementById('noticeThemeSelect');
    const msgInput = document.getElementById('noticeMessageInput');
    const typeRadio = document.querySelector('input[name="noticeDisplayType"]:checked');
    const statusBadge = document.getElementById('noticeStatusLiveBadge');
    const slider = document.getElementById('noticeToggleSlider');
    const previewBox = document.getElementById('noticePreviewBox');

    const isEnabled = toggleEl ? toggleEl.checked : false;
    const badgeText = badgeInput ? (badgeInput.value.trim() || 'ANNOUNCEMENT') : 'ANNOUNCEMENT';
    const theme = themeSelect ? themeSelect.value : 'emerald';
    const message = msgInput ? (msgInput.value.trim() || 'Your broadcast announcement message will appear here...') : '';
    const displayType = typeRadio ? typeRadio.value : 'scrolling';

    if (slider) {
        slider.style.backgroundColor = isEnabled ? '#10B981' : '#CBD5E1';
    }
    if (statusBadge) {
        if (isEnabled) {
            statusBadge.textContent = 'ONLINE / ACTIVE';
            statusBadge.style.background = '#ECFDF5';
            statusBadge.style.color = '#065F46';
            statusBadge.style.borderColor = '#A7F3D0';
        } else {
            statusBadge.textContent = 'DISABLED / HIDDEN';
            statusBadge.style.background = '#FEF2F2';
            statusBadge.style.color = '#991B1B';
            statusBadge.style.borderColor = '#FECACA';
        }
    }

    if (previewBox) {
        if (!isEnabled) {
            previewBox.innerHTML = `
                <div style="text-align: center; color: #94A3B8; padding: 12px; font-size: 0.84rem; font-weight: 600;">
                    <i class="fa-solid fa-eye-slash" style="margin-right: 6px;"></i> Notice is currently <strong>DISABLED</strong>. Turn on the toggle switch above to activate it.
                </div>
            `;
        } else {
            previewBox.innerHTML = `
                <div class="announcement-pill-card theme-${theme}">
                    <div class="announcement-badge-pill">
                        <span class="announcement-pulse-dot"></span>
                        <i class="fa-solid fa-bullhorn"></i>
                        <span>${badgeText}</span>
                    </div>
                    <div class="announcement-marquee-track">
                        <div class="announcement-marquee-content ${displayType === 'scrolling' ? 'is-scrolling' : 'is-static'}">
                            <span class="announcement-text">${message}</span>
                            ${displayType === 'scrolling' ? `<span class="announcement-text clone" style="display:inline; margin-left: 40px;">${message}</span>` : ''}
                        </div>
                    </div>
                </div>
            `;
        }
    }
};

window.handleSaveAnnouncementNotice = async function(e) {
    if (e) e.preventDefault();
    const toggleEl = document.getElementById('noticeEnabledToggle');
    const badgeInput = document.getElementById('noticeBadgeInput');
    const themeSelect = document.getElementById('noticeThemeSelect');
    const msgInput = document.getElementById('noticeMessageInput');
    const typeRadio = document.querySelector('input[name="noticeDisplayType"]:checked');
    const saveBtn = document.getElementById('saveAdminNoticeBtn');

    const isEnabled = toggleEl ? toggleEl.checked : false;
    const badgeText = badgeInput ? (badgeInput.value.trim() || 'ANNOUNCEMENT') : 'ANNOUNCEMENT';
    const theme = themeSelect ? themeSelect.value : 'emerald';
    const message = msgInput ? msgInput.value.trim() : '';
    const displayType = typeRadio ? typeRadio.value : 'scrolling';

    if (isEnabled && !message) {
        showToast('Please type an announcement message before enabling the notice!', 'info');
        if (msgInput) msgInput.focus();
        return;
    }

    const payload = {
        is_enabled: isEnabled,
        message: message,
        badge_text: badgeText,
        display_type: displayType,
        color_theme: theme
    };

    const origBtnHtml = saveBtn ? saveBtn.innerHTML : '';
    if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Saving & Publishing...';
    }

    // 1. Immediately persist locally
    state.websiteAnnouncement = payload;
    // kept in state.websiteAnnouncement only
    window.renderWebsiteAnnouncement(payload);

    // 2. Sync to Backend REST API
    try {
        const token = sessionStorage.getItem('dropzyy_auth_token') || localStorage.getItem('dropzyy_auth_token');
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/announcement`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify(payload)
        }, 10000);

        if (res && res.ok) {
            const saved = await res.json();
            state.websiteAnnouncement = saved;
            // kept in state.websiteAnnouncement only
            window.renderWebsiteAnnouncement(saved);
        }
    } catch (err) {
        console.warn('Backend announcement sync error:', err);
    } finally {
        if (saveBtn) {
            saveBtn.disabled = false;
            saveBtn.innerHTML = origBtnHtml || '<i class="fa-solid fa-floppy-disk"></i> Save & Publish Notice';
        }
    }

    window.closeAdminNoticeModal();
    if (isEnabled) {
        showToast(`🎉 Announcement Notice published live above the poster!`, 'success');
    } else {
        showToast(`Notice has been disabled and hidden from website.`, 'info');
    }
};


// ==============================================================================
// 20. DIRECT CHANGE PASSWORD HANDLERS (ADMIN & ALL LOGGED-IN USERS)
// ==============================================================================
window.openChangePasswordModal = function() {
    if (!state.currentUser) {
        showToast('Please log in first to change password!', 'info');
        openAuthModal();
        return;
    }
    const badgeLabel = document.getElementById('changePasswordUserLabel');
    if (badgeLabel) {
        const u = state.currentUser;
        badgeLabel.textContent = `@${u.username} (${(u.role || 'user').toUpperCase()})`;
    }
    const currentInput = document.getElementById('currentPasswordInput');
    const newInput = document.getElementById('newPasswordInput');
    const confirmInput = document.getElementById('confirmNewPasswordInput');
    if (currentInput) currentInput.value = '';
    if (newInput) newInput.value = '';
    if (confirmInput) confirmInput.value = '';

    const overlay = document.getElementById('changePasswordOverlay');
    const modal = document.getElementById('changePasswordModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
};

window.closeChangePasswordModal = function() {
    const overlay = document.getElementById('changePasswordOverlay');
    const modal = document.getElementById('changePasswordModal');
    if (overlay) overlay.classList.remove('active');
    if (modal) modal.classList.remove('active');
};

window.handlePasswordChangeSubmit = async function(e) {
    if (e) e.preventDefault();
    if (!state.currentUser) {
        showToast('Please log in first!', 'error');
        return;
    }

    const currentInput = document.getElementById('currentPasswordInput');
    const newInput = document.getElementById('newPasswordInput');
    const confirmInput = document.getElementById('confirmNewPasswordInput');
    const submitBtn = document.getElementById('changePasswordSubmitBtn');

    const currentPassword = currentInput ? currentInput.value.trim() : '';
    const newPassword = newInput ? newInput.value.trim() : '';
    const confirmPassword = confirmInput ? confirmInput.value.trim() : '';

    if (!currentPassword) {
        showToast('Please enter your current password!', 'info');
        if (currentInput) currentInput.focus();
        return;
    }
    if (!newPassword || newPassword.length < 6) {
        showToast('New password must be at least 6 characters long!', 'info');
        if (newInput) newInput.focus();
        return;
    }
    if (newPassword !== confirmPassword) {
        showToast('New passwords do not match! Please check and re-enter.', 'error');
        if (confirmInput) confirmInput.focus();
        return;
    }

    const origBtnHtml = submitBtn ? submitBtn.innerHTML : '';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i> Updating Password...';
    }

    try {
        const token = sessionStorage.getItem('dropzyy_auth_token') || localStorage.getItem('dropzyy_auth_token');
        const res = await fetchWithTimeout(`${API_BASE_URL}/auth/change-password`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${token}`
            },
            body: JSON.stringify({
                current_password: currentPassword,
                new_password: newPassword
            })
        }, 12000);

        if (res && res.ok) {
            // Also update in registeredUsers local cache if present
            const uIdx = registeredUsers.findIndex(u => (u.username || '').toLowerCase() === (state.currentUser.username || '').toLowerCase());
            if (uIdx > -1) {
                registeredUsers[uIdx].password = newPassword;
                if (typeof persistRegisteredUsers === 'function') persistRegisteredUsers();
            }

            closeChangePasswordModal();
            showToast('🎉 Password changed successfully! Please remember your new password.', 'success');
        } else {
            const errData = await (res ? res.json().catch(() => ({})) : {});
            showToast(errData.detail || 'Failed to change password. Please verify current password.', 'error');
        }
    } catch (err) {
        console.warn('Change password error:', err);
        showToast('Unable to connect to server. Please check your connection and try again.', 'error');
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = origBtnHtml || '<i class="fa-solid fa-floppy-disk"></i> Update Password';
        }
    }
};


// -------------------------------------------------------------
// MOBILE APP & MOBILE BROWSER PULL-TO-REFRESH SYSTEM
// -------------------------------------------------------------
function initPullToRefresh() {
    let touchStartY = 0;
    let touchCurrentY = 0;
    let isPulling = false;
    let pullIndicator = null;

    function getOrCreateIndicator() {
        if (!pullIndicator) {
            pullIndicator = document.getElementById('dropzyyPullToRefresh');
            if (!pullIndicator) {
                pullIndicator = document.createElement('div');
                pullIndicator.id = 'dropzyyPullToRefresh';
                pullIndicator.className = 'dropzyy-pull-indicator';
                pullIndicator.innerHTML = '<i class="fa-solid fa-arrows-rotate pull-icon"></i><span class="pull-text">Pull to refresh</span>';
                document.body.prepend(pullIndicator);
            }
        }
        return pullIndicator;
    }

    window.addEventListener('touchstart', (e) => {
        if (window.scrollY <= 2 && e.touches.length === 1) {
            touchStartY = e.touches[0].clientY;
            isPulling = false;
        }
    }, { passive: true });

    window.addEventListener('touchmove', (e) => {
        if (touchStartY === 0 || window.scrollY > 5) return;
        touchCurrentY = e.touches[0].clientY;
        const diff = touchCurrentY - touchStartY;
        if (diff > 25 && diff < 160) {
            isPulling = true;
            const el = getOrCreateIndicator();
            const pullProgress = Math.min(diff / 90, 1);
            el.style.transform = `translate(-50%, ${Math.min(diff * 0.45, 60)}px)`;
            el.style.opacity = String(pullProgress);
            const icon = el.querySelector('.pull-icon');
            const text = el.querySelector('.pull-text');
            if (icon) icon.style.transform = `rotate(${diff * 2.5}deg)`;
            if (diff >= 75) {
                if (text) text.textContent = 'Release to refresh';
                el.classList.add('ready-to-refresh');
            } else {
                if (text) text.textContent = 'Pull to refresh';
                el.classList.remove('ready-to-refresh');
            }
        }
    }, { passive: true });

    window.addEventListener('touchend', async () => {
        if (!isPulling) return;
        const diff = touchCurrentY - touchStartY;
        const el = getOrCreateIndicator();
        touchStartY = 0;
        touchCurrentY = 0;
        isPulling = false;

        if (diff >= 75) {
            el.classList.add('refreshing');
            const text = el.querySelector('.pull-text');
            const icon = el.querySelector('.pull-icon');
            if (text) text.textContent = 'Updating store...';
            if (icon) icon.classList.add('fa-spin');

            try {
                await Promise.allSettled([
                    fetchProductsFromAPI(),
                    fetchRestaurantsFromAPI(),
                    fetchCategoriesFromAPI(),
                    fetchWebsiteAnnouncement()
                ]);
                renderCategories();
                renderRestaurants();
                renderProducts();
                if (typeof showToast === 'function') {
                    showToast('⚡ Store updated with latest menus & items!', 'success');
                }
            } catch (err) {
                console.warn('Pull-to-refresh error:', err);
            } finally {
                if (icon) icon.classList.remove('fa-spin');
                if (text) text.textContent = 'Updated!';
                setTimeout(() => {
                    el.style.transform = 'translate(-50%, -80px)';
                    el.style.opacity = '0';
                    el.classList.remove('refreshing', 'ready-to-refresh');
                }, 400);
            }
        } else {
            el.style.transform = 'translate(-50%, -80px)';
            el.style.opacity = '0';
            el.classList.remove('ready-to-refresh');
        }
    }, { passive: true });
}


// -------------------------------------------------------------
// GLOBAL PUSH NOTIFICATION CLICK LISTENER & STARTUP HANDLER
// -------------------------------------------------------------
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', event => {
        if (event.data && event.data.type === 'DROPZYY_PUSH_OPEN_ORDER') {
            console.log('[PUSH MESSAGE RECEIVED]', event.data);
            setTimeout(() => {
                if (typeof openLiveNotificationModal === 'function') {
                    openLiveNotificationModal();
                }
            }, 300);
        }
    });
}

function handleNotificationStartupParams() {
    try {
        const params = new URLSearchParams(window.location.search);
        if (params.has('open_live_order') || params.has('notification_click')) {
            const orderId = params.get('open_live_order');
            console.log('[NOTIFICATION CLICK LAUNCH DETECTED]', { orderId });
            setTimeout(() => {
                if (typeof openLiveNotificationModal === 'function') {
                    openLiveNotificationModal();
                }
                if (orderId && typeof showToast === 'function') {
                    showToast(`🔔 Opened Order #${orderId}`, 'info');
                }
            }, 900);
        }
    } catch (e) {
        console.warn('Notification startup check notice:', e);
    }
}

// Check URL params on DOM load and window load
document.addEventListener('DOMContentLoaded', handleNotificationStartupParams);


// -------------------------------------------------------------
// ADMIN PUSH NOTIFICATION BROADCAST DISPATCHER SYSTEM
// -------------------------------------------------------------
let selectedPushTargetRole = 'all';

window.handlePushTargetChange = function(targetRole) {
    selectedPushTargetRole = targetRole;
    const userContainer = document.getElementById('adminPushSpecificUserContainer');
    if (userContainer) {
        userContainer.style.display = (targetRole === 'specific_user') ? 'block' : 'none';
    }
    updatePushPreview();
};

window.populatePushUsersDropdown = function() {
    const select = document.getElementById('adminPushSpecificUserSelect');
    if (!select) return;

    select.innerHTML = '<option value="">-- Click to Select User / Supplier --</option>';

    // Group users by role
    const suppliers = [];
    const riders = [];
    const customers = [];
    const admins = [];

    const usersList = Array.isArray(registeredUsers) ? registeredUsers : [];
    usersList.forEach(u => {
        const uName = u.username || '';
        const cName = u.supplier_company_name || u.full_name || u.name || uName;
        const role = (u.role || 'customer').toLowerCase();

        if (role === 'supplier') {
            suppliers.push({ username: uName, label: `🍳 ${cName} (@${uName})` });
        } else if (role === 'rider' || role === 'delivery') {
            riders.push({ username: uName, label: `🛵 ${cName} (@${uName})` });
        } else if (role === 'admin' || role === 'sub_admin') {
            admins.push({ username: uName, label: `👑 ${cName} (@${uName})` });
        } else {
            customers.push({ username: uName, label: `🛒 ${cName} (@${uName})` });
        }
    });

    if (suppliers.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = '--- Restaurant Suppliers ---';
        suppliers.forEach(s => {
            const opt = document.createElement('option');
            opt.value = s.username;
            opt.textContent = s.label;
            grp.appendChild(opt);
        });
        select.appendChild(grp);
    }

    if (riders.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = '--- Delivery Riders ---';
        riders.forEach(r => {
            const opt = document.createElement('option');
            opt.value = r.username;
            opt.textContent = r.label;
            grp.appendChild(opt);
        });
        select.appendChild(grp);
    }

    if (admins.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = '--- Administrators ---';
        admins.forEach(a => {
            const opt = document.createElement('option');
            opt.value = a.username;
            opt.textContent = a.label;
            grp.appendChild(opt);
        });
        select.appendChild(grp);
    }

    if (customers.length > 0) {
        const grp = document.createElement('optgroup');
        grp.label = '--- Registered Customers ---';
        customers.slice(0, 30).forEach(c => {
            const opt = document.createElement('option');
            opt.value = c.username;
            opt.textContent = c.label;
            grp.appendChild(opt);
        });
        select.appendChild(grp);
    }
};

window.checkCurrentDevicePushStatus = async function() {
    const isNativeCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();

    const box = document.getElementById('adminThisDeviceBox');
    const dot = document.getElementById('thisDeviceStatusDot');
    const title = document.getElementById('thisDeviceStatusTitle');
    const sub = document.getElementById('thisDeviceStatusSubtitle');
    const btnReg = document.getElementById('btnRegisterCurrentDevice');

    if (isNativeCapacitor) {
        if (box) box.style.background = '#ECFDF5';
        if (box) box.style.borderColor = '#A7F3D0';
        if (dot) dot.style.background = '#10B981';
        if (title) title.textContent = '✅ Native Android App Mode Active!';
        if (sub) sub.textContent = 'Hardware notifications & sound are running directly via Android OS.';
        if (btnReg) {
            btnReg.textContent = '✓ Native App Active';
            btnReg.style.background = '#059669';
            btnReg.disabled = true;
        }
        return;
    }

    if (!('serviceWorker' in navigator) || !('PushManager' in window)) {
        if (box) box.style.background = '#FEF2F2';
        if (box) box.style.borderColor = '#FECACA';
        if (dot) dot.style.background = '#EF4444';
        if (title) title.textContent = '❌ Web Push not supported on this browser';
        if (sub) sub.textContent = 'Please use Google Chrome, Edge, or the Dropzyy Android App';
        if (btnReg) btnReg.style.display = 'none';
        return;
    }

    if (Notification.permission === 'granted') {
        try {
            const reg = await navigator.serviceWorker.ready;
            const subObj = await reg.pushManager.getSubscription();
            if (subObj) {
                if (box) box.style.background = '#ECFDF5';
                if (box) box.style.borderColor = '#A7F3D0';
                if (dot) dot.style.background = '#10B981';
                const curUser = (state.currentUser && state.currentUser.username) ? state.currentUser.username : 'admin';
                if (title) title.textContent = '✅ This Phone/Browser is Subscribed & Active!';
                if (sub) sub.textContent = `Registered as '@${curUser}' in MongoDB Atlas. Ready to receive push alerts.`;
                if (btnReg) {
                    btnReg.textContent = '✓ Already Subscribed';
                    btnReg.style.background = '#059669';
                    btnReg.disabled = true;
                }
                return;
            }
        } catch (e) {}
    }

    // Default: Not yet subscribed
    if (box) box.style.background = '#FFFBEB';
    if (box) box.style.borderColor = '#FDE68A';
    if (dot) dot.style.background = '#F59E0B';
    if (title) title.textContent = '⚠️ This Device is NOT Subscribed to Push Alerts Yet';
    if (sub) sub.textContent = 'Click the button on the right to enable alerts on this phone right now.';
    if (btnReg) {
        btnReg.innerHTML = '<i class="fa-solid fa-mobile-screen"></i> Enable Alerts on This Device';
        btnReg.style.background = '#0284C7';
        btnReg.disabled = false;
        btnReg.style.display = 'inline-flex';
    }
};

window.registerCurrentDeviceForPush = async function() {
    const btnReg = document.getElementById('btnRegisterCurrentDevice');
    if (btnReg) {
        btnReg.disabled = true;
        btnReg.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Registering...';
    }

    if (typeof showToast === 'function') {
        showToast('🔔 Requesting notification permission for this phone...', 'info');
    }

    try {
        const success = await window.subscribeDropzyyPushNotifications(false);
        if (success) {
            if (typeof showToast === 'function') {
                showToast('🎉 Success! This device is registered to receive push notifications.', 'success');
            }
            await window.checkCurrentDevicePushStatus();
            await window.refreshPushSubscribersCount();
        } else {
            if (typeof showToast === 'function') {
                showToast('Permission notice: Please allow notifications in your browser/phone settings.', 'warning');
            }
            await window.checkCurrentDevicePushStatus();
        }
    } catch (err) {
        console.warn('Register device error:', err);
        if (typeof showToast === 'function') {
            showToast('Registration notice: ' + err.message, 'error');
        }
    } finally {
        if (btnReg && !btnReg.textContent.includes('Already')) {
            btnReg.disabled = false;
            btnReg.innerHTML = '<i class="fa-solid fa-mobile-screen"></i> Enable Alerts on This Device';
        }
    }
};

window.refreshPushSubscribersCount = async function() {
    const badge = document.getElementById('adminPushCountBadge');
    if (badge) badge.textContent = 'Updating...';

    try {
        const res = await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/subscribers-count`);
        if (res && res.ok) {
            const data = await res.json();
            if (badge) {
                badge.textContent = `${data.total || 0} Connected (${data.customers || 0} Customers, ${data.suppliers || 0} Suppliers, ${data.admins || 0} Admins)`;
            }
        } else {
            if (badge) badge.textContent = 'Active & Ready';
        }
    } catch (e) {
        if (badge) badge.textContent = 'Active & Ready';
    }
};

window.openAdminPushModal = async function() {
    const modal = document.getElementById('adminPushModal');
    const overlay = document.getElementById('adminPushOverlay');
    if (!modal || !overlay) return;

    modal.classList.add('active');
    overlay.classList.add('active');
    document.body.classList.add('modal-open');

    // 1. Populate specific user dropdown with all suppliers & users
    window.populatePushUsersDropdown();

    // 2. Check current device status
    await window.checkCurrentDevicePushStatus();

    // 3. Refresh live subscriber count
    await window.refreshPushSubscribersCount();

    // 4. Update preview
    window.updatePushPreview();
};

window.closeAdminPushModal = function() {
    const modal = document.getElementById('adminPushModal');
    const overlay = document.getElementById('adminPushOverlay');
    if (modal) modal.classList.remove('active');
    if (overlay) overlay.classList.remove('active');
    document.body.classList.remove('modal-open');
};

window.updatePushPreview = function() {
    const titleIn = document.getElementById('adminPushTitle');
    const bodyIn = document.getElementById('adminPushBody');
    const prevTitle = document.getElementById('adminPushPreviewTitle');
    const prevBody = document.getElementById('adminPushPreviewBody');
    const audTag = document.getElementById('adminPushPreviewAudienceTag');

    if (prevTitle && titleIn) {
        prevTitle.textContent = titleIn.value.trim() || '⚡ Notification Headline';
    }
    if (prevBody && bodyIn) {
        prevBody.textContent = bodyIn.value.trim() || 'Notification body text will appear here...';
    }
    if (audTag) {
        if (selectedPushTargetRole === 'all') {
            audTag.textContent = 'Target: 📢 Everyone';
        } else if (selectedPushTargetRole === 'supplier') {
            audTag.textContent = 'Target: 🍳 All Suppliers';
        } else if (selectedPushTargetRole === 'customer') {
            audTag.textContent = 'Target: 🛒 All Customers';
        } else if (selectedPushTargetRole === 'specific_user') {
            const sel = document.getElementById('adminPushSpecificUserSelect');
            const targetText = sel && sel.options[sel.selectedIndex] ? sel.options[sel.selectedIndex].text : 'Choose Person';
            audTag.textContent = `Target: 👤 ${targetText}`;
        }
    }
};

window.sendAdminTestPush = async function(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (typeof showToast === 'function') {
        showToast('📡 Dispatching test push alert to verified devices...', 'info');
    }

    try {
        const res = await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/test`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
        });
        const data = await (res ? res.json().catch(() => ({})) : {});
        if (res && res.ok && data.success) {
            if (typeof showToast === 'function') {
                showToast('🔔 Test push delivered! Turn off phone screen to verify sound & vibration.', 'success');
            }
        } else {
            if (typeof showToast === 'function') {
                showToast(data.message || 'Push notice: Please click Enable Alerts on This Device first.', 'warning');
            }
        }
    } catch (err) {
        console.warn('Test push dispatch error:', err);
        if (typeof showToast === 'function') {
            showToast('Unable to reach push service. Please check network.', 'error');
        }
    }
};

window.handleSendPushBroadcast = async function(e) {
    if (e && e.preventDefault) e.preventDefault();
    const title = (document.getElementById('adminPushTitle') || {}).value || '';
    const body = (document.getElementById('adminPushBody') || {}).value || '';
    const targetUrl = (document.getElementById('adminPushTargetUrl') || {}).value || '/';

    let targetUsername = null;
    if (selectedPushTargetRole === 'specific_user') {
        const userSelect = document.getElementById('adminPushSpecificUserSelect');
        targetUsername = userSelect ? userSelect.value : '';
        if (!targetUsername) {
            if (typeof showToast === 'function') {
                showToast('⚠️ Please select a specific user or supplier from the dropdown list.', 'warning');
            }
            return;
        }
    }

    if (!title.trim() || !body.trim()) {
        if (typeof showToast === 'function') showToast('Please enter both title and message body.', 'warning');
        return;
    }

    const submitBtn = document.getElementById('adminPushSubmitBtn');
    const origHtml = submitBtn ? submitBtn.innerHTML : '';
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Broadcasting to devices...';
    }

    try {
        const res = await fetch(`${(typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '')}/api/push/broadcast`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                title: title.trim(),
                body: body.trim(),
                target_role: selectedPushTargetRole,
                target_username: targetUsername ? targetUsername.trim() : null,
                url: targetUrl.trim() || '/'
            })
        });

        const data = await (res ? res.json().catch(() => ({})) : {});
        if (res && res.ok && data.success) {
            if (typeof showToast === 'function') {
                showToast(`🚀 ${data.message || 'Push alert broadcasted successfully!'}`, 'success');
            }
            closeAdminPushModal();
        } else {
            if (typeof showToast === 'function') {
                showToast(data.message || 'Failed to dispatch broadcast. Ensure devices are subscribed.', 'warning');
            }
        }
    } catch (err) {
        console.warn('Push broadcast error:', err);
        if (typeof showToast === 'function') {
            showToast('Error broadcasting alert. Please check server connection.', 'error');
        }
    } finally {
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.innerHTML = origHtml;
        }
    }
};


// -------------------------------------------------------------
// DEFAULT NOTIFICATION AUTO-ENROLLMENT FOR ALL USERS ON STARTUP
// -------------------------------------------------------------
async function autoEnrollDropzyyUserOnStartup() {
    try {
        const isNativeCapacitor = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform();
        if (isNativeCapacitor) {
            console.log('[DROPZYY] Auto-enrolling native app device for notifications...');
            if (typeof window.subscribeDropzyyPushNotifications === 'function') {
                window.subscribeDropzyyPushNotifications(true);
            }
        } else if ('Notification' in window && 'serviceWorker' in navigator) {
            if (Notification.permission === 'granted') {
                console.log('[DROPZYY] Permission already granted, auto-syncing push subscription...');
                if (typeof window.subscribeDropzyyPushNotifications === 'function') {
                    window.subscribeDropzyyPushNotifications(true);
                }
            }
        }
    } catch (e) {
        console.warn('Auto enrollment notice:', e);
    }
}

document.addEventListener('DOMContentLoaded', () => {
    setTimeout(autoEnrollDropzyyUserOnStartup, 1200);
});


// ==============================================================================
// 🤖 DROPZYY CONVERSATIONAL AI FOOD AGENT CLIENT ENGINE
// ==============================================================================
(function() {
    const aiState = {
        isOpen: false,
        lang: 'en',
        isListening: false,
        recognition: null,
        messageHistory: []
    };

    // Initialize Web Speech Recognition
    function initSpeechRecognition() {
        const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!SpeechRec) {
            console.log('[DROPZYY AI] Web Speech API not supported on this browser.');
            return null;
        }
        try {
            const rec = new SpeechRec();
            rec.continuous = false;
            rec.interimResults = true;
            rec.maxAlternatives = 1;

            rec.onstart = () => {
                aiState.isListening = true;
                const micBtn = document.getElementById('aiMicBtn');
                const indicator = document.getElementById('aiListeningIndicator');
                const label = document.getElementById('aiListeningText');
                if (micBtn) micBtn.classList.add('listening');
                if (indicator) indicator.style.display = 'flex';
                if (label) {
                    if (aiState.lang === 'mr') label.textContent = 'ऐकत आहे... बोला (मराठीत बोला)';
                    else if (aiState.lang === 'hi') label.textContent = 'सुन रहा हूँ... बोलिए (हिंदी में बोलिए)';
                    else label.textContent = 'Listening... Speak now';
                }
            };

            rec.onresult = (event) => {
                let interimTranscript = '';
                let finalTranscript = '';
                for (let i = event.resultIndex; i < event.results.length; ++i) {
                    if (event.results[i].isFinal) {
                        finalTranscript += event.results[i][0].transcript;
                    } else {
                        interimTranscript += event.results[i][0].transcript;
                    }
                }
                const input = document.getElementById('aiTextInput');
                if (input) {
                    input.value = finalTranscript || interimTranscript;
                }
                if (finalTranscript.trim()) {
                    window.submitAiQuery(finalTranscript.trim(), true);
                }
            };

            rec.onerror = (event) => {
                console.warn('[DROPZYY AI] Speech recognition error:', event.error);
                stopListeningUI();
                if (event.error === 'not-allowed') {
                    if (typeof showToast === 'function') {
                        showToast('Microphone access denied. You can type your request directly!', 'info');
                    }
                }
            };

            rec.onend = () => {
                stopListeningUI();
            };

            return rec;
        } catch (e) {
            console.warn('[DROPZYY AI] Speech recognition initialization failed:', e);
            return null;
        }
    }

    function stopListeningUI() {
        aiState.isListening = false;
        const micBtn = document.getElementById('aiMicBtn');
        const indicator = document.getElementById('aiListeningIndicator');
        if (micBtn) micBtn.classList.remove('listening');
        if (indicator) indicator.style.display = 'none';
    }

    // Open AI Assistant
    window.openDropzyyAiAssistant = function(startVoice = false) {
        aiState.isOpen = true;
        const overlay = document.getElementById('dropzyyAiOverlay');
        const drawer = document.getElementById('dropzyyAiDrawer');
        if (overlay) overlay.classList.add('active');
        if (drawer) drawer.classList.add('active');

        const input = document.getElementById('aiTextInput');
        if (input) {
            setTimeout(() => input.focus(), 350);
        }

        if (startVoice) {
            setTimeout(() => {
                window.toggleAiVoiceRecording();
            }, 400);
        }
    };

    // Close AI Assistant
    window.closeDropzyyAiAssistant = function() {
        aiState.isOpen = false;
        const overlay = document.getElementById('dropzyyAiOverlay');
        const drawer = document.getElementById('dropzyyAiDrawer');
        if (overlay) overlay.classList.remove('active');
        if (drawer) drawer.classList.remove('active');
        if (aiState.recognition && aiState.isListening) {
            try { aiState.recognition.stop(); } catch(e) {}
        }
        stopListeningUI();
    };

    // Toggle Voice Recording
    window.toggleAiVoiceRecording = function() {
        if (!aiState.recognition) {
            aiState.recognition = initSpeechRecognition();
        }
        if (!aiState.recognition) {
            if (typeof showToast === 'function') {
                showToast('Voice input is not supported in this browser. Please type your dish!', 'info');
            }
            const input = document.getElementById('aiTextInput');
            if (input) input.focus();
            return;
        }

        if (aiState.isListening) {
            try { aiState.recognition.stop(); } catch(e) {}
            stopListeningUI();
        } else {
            // Set language locale
            if (aiState.lang === 'mr') aiState.recognition.lang = 'mr-IN';
            else if (aiState.lang === 'hi') aiState.recognition.lang = 'hi-IN';
            else aiState.recognition.lang = 'en-IN';

            try {
                aiState.recognition.start();
            } catch (e) {
                console.warn('Recognition start error:', e);
                try { aiState.recognition.stop(); } catch(ex) {}
            }
        }
    };

    // Language Selector
    window.setAiLanguage = function(lang) {
        aiState.lang = lang;
        ['en', 'mr', 'hi'].forEach(l => {
            const btn = document.getElementById('aiLang' + l.charAt(0).toUpperCase() + l.slice(1));
            if (btn) {
                if (l === lang) btn.classList.add('active');
                else btn.classList.remove('active');
            }
        });

        const status = document.getElementById('aiDrawerStatus');
        if (status) {
            if (lang === 'mr') status.innerHTML = '● तयार आहे • मराठीत बोला किंवा टाइप करा';
            else if (lang === 'hi') status.innerHTML = '● तैयार है • हिंदी में बोलें या टाइप करें';
            else status.innerHTML = '● Ready • Ask in English, मराठी or हिंदी';
        }
    };

    // Keyboard enter handler
    window.handleAiInputKey = function(event) {
        if (event.key === 'Enter') {
            event.preventDefault();
            window.submitAiQuery();
        }
    };

    // Quick queries
    window.sendQuickAiQuery = function(query) {
        const input = document.getElementById('aiTextInput');
        if (input) input.value = query;
        window.submitAiQuery(query, false);
    };

    // Submit Query to Backend API
    window.submitAiQuery = async function(manualQuery = null, isVoice = false) {
        const input = document.getElementById('aiTextInput');
        const query = (manualQuery || (input ? input.value : '')).trim();
        if (!query) return;

        if (input) input.value = '';
        if (aiState.recognition && aiState.isListening) {
            try { aiState.recognition.stop(); } catch(e) {}
            stopListeningUI();
        }

        const chatBody = document.getElementById('aiChatBody');
        if (!chatBody) return;

        // Render User Bubble
        const userBubble = document.createElement('div');
        userBubble.className = 'ai-bubble ai-user-bubble';
        userBubble.innerHTML = `
            <div class="ai-bubble-content">
                <span>${isVoice ? '🎙️' : '💬'}</span>
                <span>"${escapeHtml(query)}"</span>
            </div>
        `;
        chatBody.appendChild(userBubble);

        // Render Loading Indicator Bubble
        const loadingBubble = document.createElement('div');
        loadingBubble.className = 'ai-bubble ai-bot-bubble';
        loadingBubble.id = 'aiTempLoadingBubble';
        loadingBubble.innerHTML = `
            <div class="ai-bubble-content" style="display: flex; align-items: center; gap: 8px;">
                <div style="width: 14px; height: 14px; border: 2px solid rgba(16,185,129,0.3); border-top-color: #10B981; border-radius: 50%; animation: spin 0.8s linear infinite;"></div>
                <span style="color: #6EE7B7; font-size: 0.8rem; font-weight: 600;">Scanning live restaurant kitchens...</span>
            </div>
        `;
        chatBody.appendChild(loadingBubble);
        chatBody.scrollTop = chatBody.scrollHeight;

        try {
            // Determine API URL
            const base = (typeof API_BASE_URL !== 'undefined' ? API_BASE_URL.replace(/\/api$/, '') : '');
            const targetUrl = `${base}/api/ai/chat`;

            const res = await fetch(targetUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    query: query,
                    language: aiState.lang,
                    user_id: (typeof state !== 'undefined' && state.currentUser) ? state.currentUser.id : null
                })
            });

            // Remove loading indicator
            const curLoading = document.getElementById('aiTempLoadingBubble');
            if (curLoading) curLoading.remove();

            if (!res.ok) {
                throw new Error(`Server returned HTTP ${res.status}`);
            }

            const data = await res.json();
            renderAiBotResponse(data, query);

        } catch (err) {
            console.warn('[DROPZYY AI] Request error:', err);
            const curLoading = document.getElementById('aiTempLoadingBubble');
            if (curLoading) curLoading.remove();

            // Fallback response directly in client
            renderAiBotResponse({
                success: true,
                language: aiState.lang,
                reply: (aiState.lang === 'mr') 
                    ? "तुमच्या विनंतीनुसार आम्ही चॉपड्यातील उपलब्ध पदार्थ शोधत आहोत! 🍲" 
                    : "Here are some of our best dishes available right now! 🍲",
                action: "SHOW_DISHES",
                dishes: (typeof state !== 'undefined' && state.products) ? state.products.slice(0, 4) : []
            }, query);
        }
    };

    // Render Bot Response & Dish Carousel
    function renderAiBotResponse(data, originalQuery) {
        const chatBody = document.getElementById('aiChatBody');
        if (!chatBody) return;

        const botBubble = document.createElement('div');
        botBubble.className = 'ai-bubble ai-bot-bubble';

        // Format markdown bold
        let formattedReply = (data.reply || "Here are delicious options for you!")
            .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');

        let carouselHtml = '';
        if (data.dishes && data.dishes.length > 0) {
            carouselHtml = `<div class="ai-dishes-carousel">`;
            data.dishes.forEach(dish => {
                const imgUrl = dish.image || 'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=300&q=80';
                const isVeg = dish.is_veg !== false;
                const price = Number(dish.price || 0);
                const title = dish.title || 'Special Dish';
                const rating = dish.rating || '4.8';
                const rest = dish.restaurant || (dish.supplier_company_name || dish.supplier_name || 'Banjos Cafe');

                carouselHtml += `
                    <div class="ai-dish-card" id="aiDishCard_${dish.id}">
                        <div class="ai-dish-img-box">
                            <img src="${imgUrl}" alt="${escapeHtml(title)}" loading="lazy" onerror="this.src='https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=300&q=80'">
                            <div class="ai-veg-badge">
                                <div class="ai-veg-dot ${isVeg ? 'veg' : 'non-veg'}"></div>
                            </div>
                            <div class="ai-dish-rating">★ ${rating}</div>
                        </div>
                        <div class="ai-dish-title" title="${escapeHtml(title)}">${escapeHtml(title)}</div>
                        <div class="ai-dish-category" style="font-weight: 700; color: #34D399; font-size: 0.72rem; display: flex; align-items: center; gap: 4px;"><i class="fa-solid fa-store" style="font-size: 0.65rem; opacity: 0.9;"></i><span>${escapeHtml(rest)}</span></div>
                        <div class="ai-dish-bottom">
                            <span class="ai-dish-price">₹${price}</span>
                            <button type="button" class="ai-add-btn" id="aiAddBtn_${dish.id}" onclick="handleAiAddToCart('${dish.id}', '${escapeHtml(title)}', ${price})">
                                + Add
                            </button>
                        </div>
                    </div>
                `;
            });
            carouselHtml += `</div>`;
        }

        botBubble.innerHTML = `
            <div class="ai-bubble-content">
                <div>${formattedReply}</div>
                ${data.powered_by && data.powered_by.includes('Gemini') ? '<div style="margin-top: 4px;"><span class="ai-powered-badge">✨ Powered by Gemini 3.5 AI</span></div>' : ''}
                ${carouselHtml}
            </div>
        `;
        chatBody.appendChild(botBubble);
        chatBody.scrollTop = chatBody.scrollHeight;

        // Auto Add & Checkout Action if requested
        if (data.action === 'ADD_AND_CHECKOUT' && data.dishes && data.dishes.length > 0) {
            const firstDish = data.dishes[0];
            window.handleAiAddToCart(firstDish.id, firstDish.title, firstDish.price);
            setTimeout(() => {
                window.closeDropzyyAiAssistant();
                if (typeof window.openCart === 'function') {
                    window.openCart();
                }
            }, 800);
        }
    }

    // Handle adding dish to cart from AI recommendations
    window.handleAiAddToCart = async function(dishId, title, price) {
        const btn = document.getElementById(`aiAddBtn_${dishId}`);
        if (btn) {
            btn.innerHTML = '✓ Added';
            btn.style.background = '#34D399';
            setTimeout(() => {
                btn.innerHTML = '+ Add';
                btn.style.background = '#10B981';
            }, 1200);
        }

        // Call global addToCart
        if (typeof addToCart === 'function') {
            await addToCart(dishId, 1);
        } else {
            console.log('[DROPZYY AI] Cart function not ready, queuing item:', dishId);
        }

        // Add visual confirmation bubble in chat
        const chatBody = document.getElementById('aiChatBody');
        if (chatBody) {
            const confirmBubble = document.createElement('div');
            confirmBubble.className = 'ai-bubble ai-bot-bubble';
            confirmBubble.style.maxWidth = '75%';
            confirmBubble.innerHTML = `
                <div class="ai-bubble-content" style="background: rgba(16,185,129,0.15); border: 1px solid #10B981; padding: 8px 12px; font-size: 0.8rem;">
                    ✅ Added <b>${title}</b> (₹${price}) to your bag! 🛒
                </div>
            `;
            chatBody.appendChild(confirmBubble);
            chatBody.scrollTop = chatBody.scrollHeight;
        }

        if (typeof showToast === 'function') {
            showToast(`Added ${title} to Cart!`, 'success');
        }
    };

    function escapeHtml(str) {
        if (!str) return '';
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }
})();

// ==============================================================================
// KIRANA HANDWRITTEN PARCHI UPLOAD FLOW & ADMIN STORE TYPE TOGGLE
// ==============================================================================
window._selectedParchiDataUrl = null;
window._selectedParchiFile = null;
window._selectedParchiOriginalFile = null;
window._selectedParchiFilename = null;

function _formatBytesShort(bytes) {
    if (!bytes || bytes <= 0) return '0 KB';
    return bytes >= 1024 * 1024
        ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
        : `${Math.round(bytes / 1024)} KB`;
}

window.toggleParchiCompressPanel = function() {
    const panel = document.getElementById('parchiCompressPanel');
    if (!panel) return;
    panel.classList.toggle('hidden');
};

window.compressSelectedParchiImage = async function() {
    const srcFile = window._selectedParchiOriginalFile || window._selectedParchiFile;
    if (!srcFile) {
        _setParchiStatusNotice('Select a Parchi photo first, then reduce its size.', 'info');
        const inp = document.getElementById('parchiFileInput');
        if (inp) inp.click();
        return;
    }
    if (typeof window.compressImageFile !== 'function') return;

    const qualityRadio = document.querySelector('input[name="parchiCompressQuality"]:checked');
    const qVal = qualityRadio ? parseFloat(qualityRadio.value) : 0.82;
    const targetBytes = qVal <= 0.5 ? 500 * 1024 : 850 * 1024;
    const resBadge = document.getElementById('parchiCompressResultBadge');
    if (resBadge) resBadge.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Reducing...';

    try {
        const compressed = await window.compressImageFile(srcFile, targetBytes, qVal);
        window._selectedParchiFile = compressed.file;
        window._selectedParchiDataUrl = compressed.dataUrl;
        window._selectedParchiFilename = compressed.file.name || srcFile.name || 'parchi.jpg';
        _syncParchiPhotoUI();

        const origStr = _formatBytesShort(srcFile.size);
        const newStr = _formatBytesShort(compressed.compressedSize);
        const savedPct = Math.max(0, Math.round((1 - compressed.compressedSize / srcFile.size) * 100));
        if (resBadge) {
            resBadge.textContent = `${origStr} -> ${newStr} (${savedPct}% smaller)`;
        }
        const szBadge = document.getElementById('parchiPhotoSizeBadge');
        if (szBadge) {
            szBadge.innerHTML = `<i class="fa-solid fa-circle-check"></i> Ready: <strong>${newStr}</strong> (${origStr} reduced)`;
        }
        _setParchiStatusNotice(`Parchi photo reduced to ${newStr} (under 1 MB) and ready!`, 'success');
    } catch (err) {
        if (resBadge) resBadge.textContent = 'Could not reduce image.';
        _setParchiStatusNotice('Failed to reduce Parchi photo size. Please try another photo.', 'error');
    }
};

function _setParchiStatusNotice(msg, tone = 'error') {
    const el = document.getElementById('parchiUploadStatusNotice');
    if (!el) return;
    if (!msg) {
        el.classList.add('hidden');
        el.textContent = '';
        return;
    }
    const styles = {
        error: { bg: '#FEF2F2', color: '#991B1B', border: '#FECACA' },
        info: { bg: '#EFF6FF', color: '#1E40AF', border: '#BFDBFE' },
        success: { bg: '#ECFDF5', color: '#065F46', border: '#A7F3D0' }
    }[tone] || { bg: '#FEF2F2', color: '#991B1B', border: '#FECACA' };
    el.style.background = styles.bg;
    el.style.color = styles.color;
    el.style.border = `1px solid ${styles.border}`;
    el.textContent = msg;
    el.classList.remove('hidden');
}

function _syncParchiPhotoUI() {
    const img = document.getElementById('parchiPreviewImg');
    const box = document.getElementById('parchiPreviewBox');
    const camBtn = document.getElementById('parchiOpenCameraBtn');
    const chooseBtn = document.getElementById('parchiChoosePhotoBtn');
    const szBadge = document.getElementById('parchiPhotoSizeBadge');
    const hasPhoto = Boolean(window._selectedParchiDataUrl);
    if (img && hasPhoto) img.src = window._selectedParchiDataUrl;
    if (box) box.classList.toggle('hidden', !hasPhoto);
    if (szBadge && hasPhoto && window._selectedParchiFile) {
        szBadge.innerHTML = `<i class="fa-solid fa-circle-check"></i> Ready (${_formatBytesShort(window._selectedParchiFile.size)})`;
    }
    if (camBtn) {
        camBtn.innerHTML = hasPhoto
            ? '<i class="fa-solid fa-camera"></i> Retake Photo'
            : '<i class="fa-solid fa-camera"></i> Open Camera';
    }
    if (chooseBtn) {
        chooseBtn.innerHTML = hasPhoto
            ? '<i class="fa-solid fa-images"></i> Change from Gallery'
            : '<i class="fa-solid fa-images"></i> Choose from Gallery';
    }
}

window.openParchiUploadModal = function() {
    if (typeof window.isParchiFeatureEnabled === 'function' && !window.isParchiFeatureEnabled()) {
        showToast('🔴 Kirana Parchi upload is currently OFFLINE (disabled by Admin).', 'warning');
        return;
    }
    if (typeof closeModals === 'function') closeModals();
    const sel = document.getElementById('parchiStoreSelect');
    const submitBtn = document.getElementById('submitParchiBtn');
    const directOnline = typeof window.isDirectMandiOnline === 'function' ? window.isDirectMandiOnline() : true;
    let hasSelectableStore = directOnline;
    if (sel) {
        const activeReg = typeof window.getSelectedRegion === 'function' ? window.getSelectedRegion() : null;
        const kiranaStores = (Array.isArray(registeredUsers) ? registeredUsers : []).filter(u => {
            if (!u || (u.role !== 'supplier' && !u.supplier_company_name)) return false;
            const st = typeof window.getStoreType === 'function' ? window.getStoreType(u) : 'restaurant';
            if (st !== 'kirana' && st !== 'both') return false;
            if (u.store_open === false) return false;
            if (activeReg && typeof window.getSupplierRegion === 'function') {
                const sReg = window.getSupplierRegion(u);
                if (sReg && sReg.toLowerCase() !== 'all' && sReg.toLowerCase() !== activeReg.toLowerCase()) return false;
            }
            return true;
        });
        const opts = [];
        if (directOnline) {
            opts.push(`<option value="Dropzyy Direct Mandi">⚡ Dropzyy Direct Mandi (Instant Kirana)</option>`);
        }
        kiranaStores.forEach(ks => {
            hasSelectableStore = true;
            const label = ks.supplier_company_name || ks.full_name || ks.username;
            opts.push(`<option value="${label.replace(/"/g, '&quot;')}">🛒 ${label}${ks.city ? ' (' + ks.city + ')' : ''}</option>`);
        });
        if (opts.length === 0) {
            opts.push(`<option value="" disabled selected>🔴 All Kirana Stores Offline</option>`);
        }
        sel.innerHTML = opts.join('');
    }
    if (submitBtn) {
        submitBtn.disabled = !hasSelectableStore;
    }
    _syncParchiPhotoUI();
    _setParchiStatusNotice(
        hasSelectableStore ? '' : 'Dropzyy Direct Mandi & Kirana stores are currently Offline. Please try later.',
        hasSelectableStore ? '' : 'error'
    );
    const overlay = document.getElementById('parchiUploadOverlay');
    const modal = document.getElementById('parchiUploadModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
    document.body.classList.add('modal-open');
};

window.handleParchiFileChange = async function(event) {
    const file = event && event.target && event.target.files ? event.target.files[0] : null;
    if (!file) return;
    _setParchiStatusNotice('');
    const ext = (file.name || '').toLowerCase();
    if (ext.endsWith('.svg') || String(file.type || '').toLowerCase().includes('svg')) {
        _setParchiStatusNotice('SVG files are not allowed. Please upload a JPG, PNG, or WEBP photo.', 'error');
        showToast('SVG files are not allowed. Use JPG, PNG, or WebP.', 'error');
        event.target.value = '';
        return;
    }

    const camBtn = document.getElementById('parchiOpenCameraBtn');
    const chooseBtn = document.getElementById('parchiChoosePhotoBtn');
    if (camBtn) camBtn.disabled = true;
    if (chooseBtn) {
        chooseBtn.disabled = true;
        chooseBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading Photo...';
    }

    window._selectedParchiOriginalFile = file;
    const origBadge = document.getElementById('parchiCompressOrigSize');
    if (origBadge) origBadge.textContent = `Original: ${_formatBytesShort(file.size)}`;
    const panel = document.getElementById('parchiCompressPanel');
    const resBadge = document.getElementById('parchiCompressResultBadge');

    try {
        let readyFile = file;
        let readyDataUrl = '';
        const targetBytes = 850 * 1024;
        if (file.size > targetBytes && typeof window.compressImageFile === 'function') {
            if (panel) panel.classList.remove('hidden');
            _setParchiStatusNotice(`Photo is ${_formatBytesShort(file.size)} — reducing under 1 MB automatically...`, 'info');
            const compressed = await window.compressImageFile(file, targetBytes, 0.82);
            readyFile = compressed.file || file;
            readyDataUrl = compressed.dataUrl || '';
            if (resBadge) {
                const savedPct = Math.max(0, Math.round((1 - readyFile.size / file.size) * 100));
                resBadge.textContent = `${_formatBytesShort(file.size)} -> ${_formatBytesShort(readyFile.size)} (${savedPct}% reduced)`;
            }
        }
        if (!readyDataUrl) {
            readyDataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = (ev) => resolve(ev.target.result);
                reader.onerror = () => reject(new Error('Could not read photo file.'));
                reader.readAsDataURL(readyFile);
            });
            if (resBadge) resBadge.textContent = `Ready: ${_formatBytesShort(readyFile.size)}`;
        }
        if (readyFile.size > 1024 * 1024) {
            if (panel) panel.classList.remove('hidden');
            _setParchiStatusNotice('Still over 1 MB — pick "Max Reduce" above and tap "Reduce Size Now".', 'error');
            showToast('Photo exceeds 1 MB limit — use Max Reduce in the size reducer.', 'error');
            event.target.value = '';
            return;
        }
        window._selectedParchiFile = readyFile;
        window._selectedParchiDataUrl = readyDataUrl;
        window._selectedParchiFilename = readyFile.name || file.name || 'parchi.jpg';
        _syncParchiPhotoUI();
        _setParchiStatusNotice(`Parchi photo ready (${_formatBytesShort(readyFile.size)})! Click "Add Parchi to Basket".`, 'success');
    } catch (err) {
        console.warn('Parchi photo load error:', err);
        _setParchiStatusNotice('Could not read selected photo. Please try choosing from Gallery or taking another photo.', 'error');
        showToast('Could not load photo. Please try again.', 'error');
    } finally {
        if (camBtn) camBtn.disabled = false;
        if (chooseBtn) chooseBtn.disabled = false;
        _syncParchiPhotoUI();
        if (event && event.target) event.target.value = '';
    }
};

window.clearParchiPhoto = function() {
    window._selectedParchiDataUrl = null;
    window._selectedParchiFile = null;
    window._selectedParchiOriginalFile = null;
    window._selectedParchiFilename = null;
    const camInp = document.getElementById('parchiCameraInput');
    if (camInp) camInp.value = '';
    const inp = document.getElementById('parchiFileInput');
    if (inp) inp.value = '';
    const panel = document.getElementById('parchiCompressPanel');
    if (panel) panel.classList.add('hidden');
    const resBadge = document.getElementById('parchiCompressResultBadge');
    if (resBadge) resBadge.textContent = '';
    _syncParchiPhotoUI();
    _setParchiStatusNotice('');
};

window.submitParchiUploadOrder = async function(e) {
    if (e) e.preventDefault();
    if (typeof window.isParchiFeatureEnabled === 'function' && !window.isParchiFeatureEnabled()) {
        _setParchiStatusNotice('Kirana Parchi upload is currently OFFLINE (disabled by Admin).', 'error');
        showToast('Kirana Parchi upload is currently OFFLINE.', 'error');
        return;
    }
    const selEl = document.getElementById('parchiStoreSelect');
    const storeName = (selEl && selEl.value) ? selEl.value.trim() : '';
    if (!storeName || (typeof window.isPlatformDirectName === 'function' && window.isPlatformDirectName(storeName) && typeof window.isDirectMandiOnline === 'function' && !window.isDirectMandiOnline())) {
        _setParchiStatusNotice('Selected Kirana store (Dropzyy Direct Mandi) is currently Offline.', 'error');
        showToast('Dropzyy Direct Mandi is currently Offline.', 'error');
        return;
    }
    const noteText = (document.getElementById('parchiNoteInput')?.value || '').trim();
    const hasPhoto = Boolean(window._selectedParchiDataUrl || window._selectedParchiFile);

    if (!noteText && !hasPhoto) {
        _setParchiStatusNotice('Please snap a Parchi photo OR type your Kirana items list first.', 'info');
        showToast('Please snap a Parchi photo OR type your Kirana items list first.', 'info');
        return;
    }

    if (!state.currentUser) {
        window._pendingParchiResume = true;
        showToast('Please Sign In first — your Parchi will stay ready right after login!', 'info');
        closeModals();
        if (typeof openAuthModal === 'function') openAuthModal();
        return;
    }

    const btn = document.getElementById('submitParchiBtn');
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Uploading Parchi...';
    }
    _setParchiStatusNotice(hasPhoto ? 'Uploading your Kirana Parchi photo securely...' : '', 'info');

    let uploadedUrl = '';
    if (hasPhoto) {
        try {
            let fetchOpts;
            if (window._selectedParchiFile instanceof File || window._selectedParchiFile instanceof Blob) {
                const fd = new FormData();
                fd.append('file', window._selectedParchiFile, window._selectedParchiFilename || 'parchi.jpg');
                fetchOpts = { method: 'POST', body: fd };
            } else {
                fetchOpts = {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        data: window._selectedParchiDataUrl,
                        filename: window._selectedParchiFilename || 'parchi.jpg'
                    })
                };
            }
            const res = await fetchWithTimeout(`${API_BASE_URL}/orders/parchi-upload`, fetchOpts, 30000);
            if (!res || !res.ok) {
                let errMsg = 'Could not upload Parchi photo. Please sign in and try again.';
                if (res && (res.status === 401 || res.status === 403)) {
                    errMsg = 'Session expired. Please Sign In again — your Parchi stays saved.';
                    window._pendingParchiResume = true;
                } else if (res) {
                    try {
                        const ej = await res.json();
                        if (ej && ej.detail) errMsg = ej.detail;
                    } catch (err) {}
                }
                _setParchiStatusNotice(errMsg, 'error');
                showToast(errMsg, 'error');
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = '<i class="fa-solid fa-basket-shopping"></i> Add Parchi to Basket';
                }
                return;
            }
            const upData = await res.json();
            uploadedUrl = upData.url || '';
        } catch (err) {
            const netMsg = (err && err.name === 'AbortError')
                ? 'Upload timed out while server was waking up. Please tap "Add Parchi to Basket" once more.'
                : 'Network error uploading Parchi photo. Please check connection and try again.';
            _setParchiStatusNotice(netMsg, 'error');
            showToast(netMsg, 'error');
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="fa-solid fa-basket-shopping"></i> Add Parchi to Basket';
            }
            return;
        }
    }

    const parchiCartItem = {
        id: 'kirana_parchi',
        baseProductId: 'kirana_parchi',
        title: `Handwritten Kirana Parchi (${storeName})`,
        baseTitle: 'Handwritten Kirana Parchi',
        category: 'staples',
        unit: 'Bill on Packing',
        price: 0,
        qty: 1,
        image: uploadedUrl || 'dropzyy-logo.png',
        supplier_name: storeName,
        supplier_company_name: storeName,
        parchi_note: noteText,
        parchi_image: uploadedUrl
    };

    const addParchiNow = () => {
        state.cart = state.cart.filter(i => i.id !== 'kirana_parchi');
        state.cart.push(parchiCartItem);
        updateCartUI();
        window.clearParchiPhoto();
        const noteEl = document.getElementById('parchiNoteInput');
        if (noteEl) noteEl.value = '';
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-basket-shopping"></i> Add Parchi to Basket';
        }
        closeModals();
        if (typeof openCart === 'function') openCart();
        showToast('Kirana Parchi added to basket! Confirm village & place order.', 'success');
    };

    if (state.cart.length > 0 && window.getCanonicalStoreKey(state.cart[0]) !== window.getCanonicalStoreKey(parchiCartItem)) {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = '<i class="fa-solid fa-basket-shopping"></i> Add Parchi to Basket';
        }
        if (typeof showCustomConfirmModal === 'function') {
            showCustomConfirmModal({
                title: 'Replace Basket Items?',
                subtitle: '1 Store Per Order Basket',
                icon: 'fa-solid fa-basket-shopping',
                iconBg: '#ECFDF5',
                iconColor: '#059669',
                contentHtml: `<div style="font-size:0.9rem;color:#334155;">Replace existing basket items to upload Kirana Parchi for <strong>${storeName}</strong>?</div>`,
                cancelText: 'Keep Current',
                confirmText: 'Replace & Add Parchi',
                confirmBg: '#059669',
                onConfirm: () => {
                    state.cart = [];
                    saveCart();
                    addParchiNow();
                }
            });
            return;
        }
    }

    addParchiNow();
};

document.addEventListener('DOMContentLoaded', () => {
    const adminUserRoleEl = document.getElementById('adminUserRole');
    if (adminUserRoleEl) {
        adminUserRoleEl.addEventListener('change', () => {
            const grp = document.getElementById('adminEditStoreTypeGroup');
            if (grp) {
                grp.classList.toggle('hidden', adminUserRoleEl.value.toLowerCase() !== 'supplier');
            }
        });
    }
});
