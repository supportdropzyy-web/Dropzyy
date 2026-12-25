/* Dropzyy Lazy Admin & Supplier Tools Bundle (loaded on demand for Admin/Supplier roles) */
(function() {

// --- Extracted Module: chart_vars ---
let trendChartInstance = null;
let cityChartInstance = null;
let statusChartInstance = null;
let categoryChartInstance = null;
let visitorChartInstance = null;
let restaurantRevenueChartInstance = null;

// --- Extracted Module: analytics_and_insights ---
window.openDataAnalyticsModal = async function(focusSection = '') {
    closeModals();
    const overlay = document.getElementById('dataAnalyticsOverlay');
    const modal = document.getElementById('dataAnalyticsModal');
    if (overlay && modal) {
        overlay.classList.add('active');
        modal.classList.add('active');
    }

    if (typeof window.ensureChartJsLoaded === 'function') {
        try { await window.ensureChartJsLoaded(); } catch (_) {}
    }
    if (typeof window.ensureChartJsLoaded === 'function') {
        try { await window.ensureChartJsLoaded(); } catch (_) {}
    }
    await Promise.allSettled([
        fetchOrdersFromAPI(),
        window.fetchDeliverySettingsFromAPI(),
        typeof window.loadCommissionProfitAnalytics === 'function' ? window.loadCommissionProfitAnalytics(true) : Promise.resolve()
    ]);
    renderDataAnalyticsDashboard();
    if (focusSection === 'commission_profit') {
        setTimeout(() => {
            document.getElementById('adminCommissionProfitSection')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
    }
};

window.closeDataAnalyticsModal = function() {
    closeModals();
    if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch(e){}
    }
};

window.refreshAnalyticsCharts = async function() {
    await Promise.allSettled([
        fetchOrdersFromAPI(),
        window.fetchDeliverySettingsFromAPI(),
        typeof window.loadCommissionProfitAnalytics === 'function' ? window.loadCommissionProfitAnalytics(false) : Promise.resolve()
    ]);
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

function _numSettingOr(val, fallback) {
    if (val === undefined || val === null || val === '') return fallback;
    const n = Number(val);
    return Number.isFinite(n) ? n : fallback;
}

window.syncDeliveryInputs = function(type, val) {
    const syncTextPair = (idA, idB) => {
        [idA, idB].forEach(id => {
            const el = document.getElementById(id);
            if (el && String(el.value) !== String(val)) el.value = val;
        });
    };
    const syncCheckPair = (idA, idB) => {
        [idA, idB].forEach(id => {
            const el = document.getElementById(id);
            if (el) el.checked = Boolean(val);
        });
    };
    if (type === 'threshold') {
        syncTextPair('adminFreeDeliveryThreshold', 'modalFreeDeliveryThreshold');
    } else if (type === 'fee') {
        syncTextPair('adminStandardDeliveryFee', 'modalStandardDeliveryFee');
    } else if (type === 'min') {
        syncTextPair('adminMinOrderValue', 'modalMinOrderValue');
    } else if (type === 'food_threshold') {
        syncTextPair('adminFoodFreeDeliveryThreshold', 'modalFoodFreeDeliveryThreshold');
    } else if (type === 'food_fee') {
        syncTextPair('adminFoodStandardDeliveryFee', 'modalFoodStandardDeliveryFee');
    } else if (type === 'food_min') {
        syncTextPair('adminFoodMinOrderValue', 'modalFoodMinOrderValue');
    } else if (type === 'food_instant') {
        syncCheckPair('adminFoodInstantDeliveryEnabled', 'modalFoodInstantDeliveryEnabled');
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
        base_delivery_fee: 20,
        food_free_delivery_threshold: 299,
        food_standard_delivery_fee: 29,
        food_min_order_value: 99,
        food_instant_delivery_enabled: true
    };
    const cType = s.charge_type || 'threshold';
    const grocThresh = _numSettingOr(s.free_delivery_threshold, 300);
    const grocFee = _numSettingOr(s.standard_delivery_fee, 30);
    const grocMin = _numSettingOr(s.min_order_value, 50);
    const foodThresh = _numSettingOr(s.food_free_delivery_threshold, 299);
    const foodFee = _numSettingOr(s.food_standard_delivery_fee, 29);
    const foodMin = _numSettingOr(s.food_min_order_value, 99);
    const foodInstant = s.food_instant_delivery_enabled !== false;

    // Populate Analytics Dashboard Form (Grocery + Food)
    const adminThresh = document.getElementById('adminFreeDeliveryThreshold');
    const adminFee = document.getElementById('adminStandardDeliveryFee');
    const adminMin = document.getElementById('adminMinOrderValue');
    const adminFoodThresh = document.getElementById('adminFoodFreeDeliveryThreshold');
    const adminFoodFee = document.getElementById('adminFoodStandardDeliveryFee');
    const adminFoodMin = document.getElementById('adminFoodMinOrderValue');
    const adminFoodInstant = document.getElementById('adminFoodInstantDeliveryEnabled');
    if (adminThresh) adminThresh.value = grocThresh;
    if (adminFee) adminFee.value = grocFee;
    if (adminMin) adminMin.value = grocMin;
    if (adminFoodThresh) adminFoodThresh.value = foodThresh;
    if (adminFoodFee) adminFoodFee.value = foodFee;
    if (adminFoodMin) adminFoodMin.value = foodMin;
    if (adminFoodInstant) adminFoodInstant.checked = foodInstant;

    const adminRadios = document.querySelectorAll('input[name="adminDeliveryChargeType"]');
    adminRadios.forEach(r => { r.checked = (r.value === cType); });

    // Populate Standalone Modal Form (Grocery + Food)
    const modalThresh = document.getElementById('modalFreeDeliveryThreshold');
    const modalFee = document.getElementById('modalStandardDeliveryFee');
    const modalMin = document.getElementById('modalMinOrderValue');
    const modalFoodThresh = document.getElementById('modalFoodFreeDeliveryThreshold');
    const modalFoodFee = document.getElementById('modalFoodStandardDeliveryFee');
    const modalFoodMin = document.getElementById('modalFoodMinOrderValue');
    const modalFoodInstant = document.getElementById('modalFoodInstantDeliveryEnabled');
    if (modalThresh) modalThresh.value = grocThresh;
    if (modalFee) modalFee.value = grocFee;
    if (modalMin) modalMin.value = grocMin;
    if (modalFoodThresh) modalFoodThresh.value = foodThresh;
    if (modalFoodFee) modalFoodFee.value = foodFee;
    if (modalFoodMin) modalFoodMin.value = foodMin;
    if (modalFoodInstant) modalFoodInstant.checked = foodInstant;

    const modalRadios = document.querySelectorAll('input[name="modalDeliveryChargeType"]');
    modalRadios.forEach(r => { r.checked = (r.value === cType); });

    // Populate Per-KM fields
    const baseDist = document.getElementById('modalBaseDistanceKm');
    const baseFee = document.getElementById('modalBaseDeliveryFee');
    const perKmRate = document.getElementById('modalPerKmRate');
    if (baseDist) baseDist.value = _numSettingOr(s.base_km, 2);
    if (baseFee) baseFee.value = _numSettingOr(s.base_delivery_fee, 20);
    if (perKmRate) perKmRate.value = _numSettingOr(s.per_km_rate, 10);

    window.toggleDeliveryConfigInputs();

    // Update Policy Summary Banners (Grocery + Food split clearly)
    let grocSummary = '';
    if (cType === 'free') {
        grocSummary = '🛒 Grocery: 100% Free Delivery on all Grocery orders';
    } else if (cType === 'fixed') {
        grocSummary = `🛒 Grocery: Fixed ₹${grocFee} delivery fee (Min: ₹${grocMin})`;
    } else if (cType === 'location') {
        grocSummary = `🛒 Grocery: Village-wise fee & min limit (Default Min: ₹${grocMin})`;
    } else if (cType === 'per_km') {
        grocSummary = `🛒 Grocery: Per-KM ₹${_numSettingOr(s.base_delivery_fee, 20)} for ${_numSettingOr(s.base_km, 2)}KM + ₹${_numSettingOr(s.per_km_rate, 10)}/KM (Min: ₹${grocMin})`;
    } else {
        grocSummary = `🛒 Grocery: FREE >= ₹${grocThresh}, else ₹${grocFee} (Min: ₹${grocMin})`;
    }
    const foodModeLabel = foodInstant ? 'Instant 25-40m (No Slots)' : 'Follows Delivery Mode';
    const foodSummary = `🍽️ Food: ${foodModeLabel} • FREE >= ₹${foodThresh}, else ₹${foodFee} (Min: ₹${foodMin})`;
    const summaryText = `${grocSummary}   |   ${foodSummary}`;

    const bannerText1 = document.getElementById('adminDeliveryRuleSummaryText');
    const bannerText2 = document.getElementById('modalDeliveryActiveRuleText');
    if (bannerText1) bannerText1.textContent = summaryText;
    if (bannerText2) bannerText2.textContent = summaryText;
    if (typeof window.syncDeliveryModalSlotSummary === 'function') window.syncDeliveryModalSlotSummary();
}

window.saveDeliverySettings = async function(event) {
    if (event) event.preventDefault();
    const fromAnalytics = Boolean(event && event.target && event.target.id === 'deliveryConfigForm');

    let cType = 'threshold';
    const preferredRadioName = fromAnalytics ? 'adminDeliveryChargeType' : 'modalDeliveryChargeType';
    const fallbackRadioName = fromAnalytics ? 'modalDeliveryChargeType' : 'adminDeliveryChargeType';
    const primaryRadios = document.querySelectorAll(`input[name="${preferredRadioName}"]:checked`);
    if (primaryRadios.length) cType = primaryRadios[0].value;
    else {
        const secondaryRadios = document.querySelectorAll(`input[name="${fallbackRadioName}"]:checked`);
        if (secondaryRadios.length) cType = secondaryRadios[0].value;
    }

    const pickEl = (modalId, adminId) => fromAnalytics
        ? (document.getElementById(adminId) || document.getElementById(modalId))
        : (document.getElementById(modalId) || document.getElementById(adminId));

    const threshInput = pickEl('modalFreeDeliveryThreshold', 'adminFreeDeliveryThreshold');
    const feeInput = pickEl('modalStandardDeliveryFee', 'adminStandardDeliveryFee');
    const minInput = pickEl('modalMinOrderValue', 'adminMinOrderValue');
    const foodThreshInput = pickEl('modalFoodFreeDeliveryThreshold', 'adminFoodFreeDeliveryThreshold');
    const foodFeeInput = pickEl('modalFoodStandardDeliveryFee', 'adminFoodStandardDeliveryFee');
    const foodMinInput = pickEl('modalFoodMinOrderValue', 'adminFoodMinOrderValue');
    const foodInstantInput = pickEl('modalFoodInstantDeliveryEnabled', 'adminFoodInstantDeliveryEnabled');
    const baseDistInput = document.getElementById('modalBaseDistanceKm');
    const baseFeeInput = document.getElementById('modalBaseDeliveryFee');
    const perKmRateInput = document.getElementById('modalPerKmRate');

    const thresholdVal = _numSettingOr(threshInput ? threshInput.value : undefined, 300);
    const feeVal = _numSettingOr(feeInput ? feeInput.value : undefined, 30);
    const minVal = _numSettingOr(minInput ? minInput.value : undefined, 50);
    const foodThresholdVal = _numSettingOr(foodThreshInput ? foodThreshInput.value : undefined, 299);
    const foodFeeVal = _numSettingOr(foodFeeInput ? foodFeeInput.value : undefined, 29);
    const foodMinVal = _numSettingOr(foodMinInput ? foodMinInput.value : undefined, 99);
    const foodInstantVal = foodInstantInput ? Boolean(foodInstantInput.checked) : true;
    const baseKmVal = _numSettingOr(baseDistInput ? baseDistInput.value : undefined, 2);
    const baseFeeVal = _numSettingOr(baseFeeInput ? baseFeeInput.value : undefined, 20);
    const perKmRateVal = _numSettingOr(perKmRateInput ? perKmRateInput.value : undefined, 10);

    state.deliverySettings = {
        free_delivery_threshold: thresholdVal,
        standard_delivery_fee: feeVal,
        is_free_delivery_enabled: cType === 'threshold' || cType === 'free' || cType === 'per_km' || cType === 'location',
        charge_type: cType,
        min_order_value: minVal,
        base_km: baseKmVal,
        base_delivery_fee: baseFeeVal,
        per_km_rate: perKmRateVal,
        food_free_delivery_threshold: foodThresholdVal,
        food_standard_delivery_fee: foodFeeVal,
        food_min_order_value: foodMinVal,
        food_instant_delivery_enabled: foodInstantVal,
        direct_mandi_open: (typeof window.isDirectMandiOnline === 'function') ? window.isDirectMandiOnline() : true,
        parchi_enabled: (typeof window.isParchiFeatureEnabled === 'function') ? window.isParchiFeatureEnabled() : true,
        grocery_slots_enabled: state.deliverySettings?.grocery_slots_enabled !== false,
        grocery_slots_allow_next_day: state.deliverySettings?.grocery_slots_allow_next_day !== false,
        grocery_slots: state.deliverySettings?.grocery_slots || [],
        description: `Configured: ${cType} mode (Grocery: ₹${feeVal}/free>=₹${thresholdVal}/min₹${minVal}; Food: ₹${foodFeeVal}/free>=₹${foodThresholdVal}/min₹${foodMinVal})`
    };

    const status1 = document.getElementById('deliveryConfigSaveStatus');
    const status2 = document.getElementById('modalDeliverySaveStatus');
    const msg = '<span style="color: #059669;"><i class="fa-solid fa-circle-check"></i> Grocery & Food delivery settings saved!</span>';
    if (status1) status1.innerHTML = msg;
    if (status2) status2.innerHTML = msg;

    populateDeliveryConfigForms();
    if (typeof updateCartUI === 'function') updateCartUI();

    showToast('🚚 Grocery & Food Delivery settings saved and active!', 'success');

    // Sync to Backend Database (Admin required)
    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetch(`${API_BASE_URL}/admin/delivery-settings`, {
            method: 'PUT',
            headers: headers,
            body: JSON.stringify(state.deliverySettings)
        });
        if (res && res.ok) {
            const saved = await res.json();
            if (saved && typeof saved === 'object') {
                state.deliverySettings = Object.assign({}, state.deliverySettings, saved);
                populateDeliveryConfigForms();
                if (typeof updateCartUI === 'function') updateCartUI();
            }
        }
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

    // 2. Compute Filter Start and End Dates in IST (UTC+05:30)
    const istNow = new Date(Date.now() + 5.5 * 3600 * 1000);
    let startDateStr = '';
    let endDateStr = istNow.toISOString().split('T')[0];

    if (range === 'today') {
        startDateStr = endDateStr;
    } else if (range === '30d') {
        const d30 = new Date(istNow.getTime() - 30 * 86400 * 1000);
        startDateStr = d30.toISOString().split('T')[0];
    } else if (range === 'this_month') {
        startDateStr = `${istNow.toISOString().slice(0, 7)}-01`;
    } else if (range === 'all') {
        startDateStr = '2020-01-01';
    } else if (range === 'custom' && state.analyticsCustomStartDate && state.analyticsCustomEndDate) {
        startDateStr = state.analyticsCustomStartDate;
        endDateStr = state.analyticsCustomEndDate;
    } else { // default '7d'
        const d7 = new Date(istNow.getTime() - 7 * 86400 * 1000);
        startDateStr = d7.toISOString().split('T')[0];
    }

    const startInput = document.getElementById('analyticsStartDate');
    const endInput = document.getElementById('analyticsEndDate');
    if (startInput) startInput.value = startDateStr;
    if (endInput) endInput.value = endDateStr;

    // 3. 🌐 Fetch & Render Visitor Analytics (Feature 1)
    try {
        const visRes = await fetch(`${API_BASE_URL}/analytics/visitors?range_type=${encodeURIComponent(range)}&start_date=${encodeURIComponent(startDateStr)}&end_date=${encodeURIComponent(endDateStr)}&_t=${Date.now()}`);
        if (visRes && visRes.ok) {
            const visData = await visRes.json();
            const summary = visData.summary || {};

            const statToday = document.getElementById('statVisitorToday');
            const statTodayUnique = document.getElementById('statVisitorTodayUnique');
            const statMonth = document.getElementById('statVisitorMonth');
            const statRange = document.getElementById('statVisitorRange');
            const statUnique = document.getElementById('statVisitorUnique');
            const rangeLabel = document.getElementById('statVisitorFilterLabel');
            const devBadge = document.getElementById('visitorDevicesBadge');

            if (statToday) statToday.textContent = summary.today_visits || 0;
            if (statTodayUnique) statTodayUnique.textContent = summary.today_unique_visitors !== undefined ? summary.today_unique_visitors : 0;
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
        if (sName && !window.isPlatformDirectName(sName)) {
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

            const rName = window.formatDisplayStoreName(i.supplier_company_name || i.supplier_name || i.supplierName || 'Dropzyy');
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

    if (typeof window.loadAdminProductInsights === 'function') {
        window.loadAdminProductInsights();
    }
}


/* ==========================================
   Shared Product Ratings, Feedback & Best-Selling Insights
   ========================================== */
window._insightsPanelUiState = window._insightsPanelUiState || {};
window._productInsightsById = window._productInsightsById || {};
window._latestProductInsightsData = null;

window.fetchProductInsights = async function(storeFilter = '') {
    const token = typeof window._getAuthTokenForRatings === 'function' ? window._getAuthTokenForRatings() : '';
    if (!token) return null;
    try {
        const cleanStore = String(storeFilter || '').trim();
        const qs = cleanStore && cleanStore !== 'all' ? `?store=${encodeURIComponent(cleanStore)}` : '';
        const res = await fetchWithTimeout(`${API_BASE_URL}/analytics/product-insights${qs}`, {
            headers: { 'Authorization': `Bearer ${token}` }
        }, 10000);
        if (!res || !res.ok) return null;
        const data = await res.json();
        window._latestProductInsightsData = data;
        if (!cleanStore || cleanStore === 'all') {
            const map = {};
            (data.all_products || []).forEach(p => {
                if (p && p.product_id) map[String(p.product_id).replace(/__v_.*$/, '')] = p;
            });
            window._productInsightsById = map;
        }
        return data;
    } catch (err) {
        console.warn('Product insights fetch warning:', err);
        return null;
    }
};

window.switchInsightsPanelTab = function(containerId, tabName) {
    const st = window._insightsPanelUiState[containerId] || { tab: 'overview', starFilter: 'all', store: 'all', data: null, opts: {} };
    st.tab = tabName || 'overview';
    window._insightsPanelUiState[containerId] = st;
    if (st.data) window.renderInsightsPanel(containerId, st.data, st.opts);
};

window.setInsightsFeedbackFilter = function(containerId, starFilter) {
    const st = window._insightsPanelUiState[containerId] || { tab: 'overview', starFilter: 'all', store: 'all', data: null, opts: {} };
    st.starFilter = starFilter || 'all';
    window._insightsPanelUiState[containerId] = st;
    if (st.data) window.renderInsightsPanel(containerId, st.data, st.opts);
};

window.onAdminInsightsStoreChange = async function(containerId, storeVal) {
    const st = window._insightsPanelUiState[containerId] || { tab: 'overview', starFilter: 'all', store: 'all', data: null, opts: {} };
    st.store = storeVal || 'all';
    window._insightsPanelUiState[containerId] = st;
    const data = await window.fetchProductInsights(st.store);
    if (data) window.renderInsightsPanel(containerId, data, st.opts);
};

window.adminRemoveInsightFeedback = async function(productId, ratingId, containerId) {
    const token = typeof window._getAuthTokenForRatings === 'function' ? window._getAuthTokenForRatings() : '';
    if (!token) return;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/products/${encodeURIComponent(productId)}/ratings?rating_id=${encodeURIComponent(ratingId)}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${token}` }
        }, 8000);
        if (!res || !res.ok) {
            showToast('Could not remove rating entry.', 'info');
            return;
        }
        const summary = await res.json();
        if (typeof window._applyProductRatingSummaryToState === 'function') {
            window._applyProductRatingSummaryToState(productId, summary);
        }
        const st = window._insightsPanelUiState[containerId] || {};
        const data = await window.fetchProductInsights(st.store || '');
        if (data) window.renderInsightsPanel(containerId, data, st.opts || {});
        if (typeof window.renderFilteredSupplierProductsList === 'function') window.renderFilteredSupplierProductsList();
        showToast('Customer rating removed.', 'info');
    } catch (e) {
        showToast('Error deleting feedback.', 'info');
    }
};

window._buildInsightsProductRowHtml = function(item, mode, rankIdx) {
    const esc = window._escapeRatingText || (s => String(s || ''));
    const isMandiView = typeof window.isMandiRestrictedView === 'function' && window.isMandiRestrictedView();
    const safePid = String(item.product_id || '').replace(/'/g, "\\'");
    const ratNum = Number(item.average_rating || 0);
    const revCnt = Number(item.reviews_count || 0);
    const soldNum = Number(item.units_sold || 0);
    const revVal = Number(item.revenue || 0);
    const badgeRight = mode === 'rated'
        ? `<span class="sup-metric-pill-rating"><i class="fa-solid fa-star" style="color:#F59E0B;"></i> ${ratNum.toFixed(1)} (${revCnt})</span>`
        : `<span class="sup-metric-pill-sold">#${rankIdx + 1} • ${soldNum} sold${isMandiView ? '' : ` • ₹${Math.round(revVal)}`}</span>`;
    const subMetric = mode === 'rated'
        ? `${soldNum > 0 ? `${soldNum} sold${isMandiView ? '' : ` • ₹${Math.round(revVal)}`}` : '0 units sold yet'}${item.latest_review ? ` • "${esc(item.latest_review.slice(0, 60))}"` : ''}`
        : `${revCnt > 0 ? `⭐ ${ratNum.toFixed(1)} (${revCnt} reviews)` : '☆ No ratings yet'} • ${item.orders_count || 0} order${(item.orders_count || 0) === 1 ? '' : 's'}`;
    return `
        <div class="insights-row">
            <img src="${esc(item.image || 'dropzyy-logo.png')}" alt="${esc(item.title)}" onerror="this.src='dropzyy-logo.png'">
            <div class="insights-row-main">
                <div class="insights-row-title" title="${esc(item.title)}">${esc(item.title)}</div>
                <div class="insights-row-meta">${esc(item.supplier_name || 'Dropzyy')} • ${subMetric}</div>
            </div>
            <div style="display:flex; flex-direction:column; align-items:flex-end; gap:4px; flex-shrink:0;">
                ${badgeRight}
                <button type="button" class="btn btn-secondary btn-sm" onclick="openQuickView('${safePid}', { focusRating: true })" style="padding:2px 8px; font-size:0.7rem; border-radius:6px; font-weight:700;">View</button>
            </div>
        </div>
    `;
};

window.renderInsightsPanel = function(containerId, data, opts = {}) {
    const el = document.getElementById(containerId);
    if (!el || !data) return;
    const esc = window._escapeRatingText || (s => String(s || ''));
    const prev = window._insightsPanelUiState[containerId] || {};
    const uiState = {
        tab: prev.tab || 'overview',
        starFilter: prev.starFilter || 'all',
        store: prev.store || 'all',
        data: data,
        opts: opts
    };
    window._insightsPanelUiState[containerId] = uiState;

    const sum = data.summary || {};
    const topRated = Array.isArray(data.top_rated_products) ? data.top_rated_products : [];
    const topSelling = Array.isArray(data.top_selling_products) ? data.top_selling_products : [];
    const rawFeedback = Array.isArray(data.recent_feedback) ? data.recent_feedback : [];
    const filteredFeedback = rawFeedback.filter(f => {
        const rv = Number(f.rating || 0);
        if (uiState.starFilter === '5') return rv >= 4.5;
        if (uiState.starFilter === '4plus') return rv >= 4.0;
        if (uiState.starFilter === 'low') return rv <= 3.0;
        return true;
    });

    const isAdminUser = Boolean(opts.isAdmin && state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin'));
    const isMandiView = typeof window.isMandiRestrictedView === 'function' && window.isMandiRestrictedView();
    const stores = Array.isArray(sum.stores) ? sum.stores : [];
    const storePickerHtml = isAdminUser ? `
        <select id="${containerId}_storeSelect" onchange="window.onAdminInsightsStoreChange('${containerId}', this.value)" style="padding:6px 10px; border-radius:8px; border:1.5px solid #CBD5E1; font-size:0.78rem; font-weight:700; background:#FFFFFF; color:#0F172A;">
            <option value="all" ${uiState.store === 'all' ? 'selected' : ''}>All Stores (${stores.length})</option>
            ${stores.map(s => `<option value="${esc(s)}" ${uiState.store.toLowerCase() === s.toLowerCase() ? 'selected' : ''}>${esc(s)}</option>`).join('')}
        </select>
    ` : '';

    const tabBtn = (key, label, icon) => `
        <button type="button" class="insights-tab-btn ${uiState.tab === key ? 'active' : ''}" onclick="window.switchInsightsPanelTab('${containerId}', '${key}')">
            <i class="${icon}"></i> ${label}
        </button>
    `;

    const highRatedBlock = `
        <div class="insights-subcard">
            <h5><span><i class="fa-solid fa-star text-warning"></i> High-Rated Items</span><span style="font-size:0.72rem; color:#64748B;">${topRated.length} rated</span></h5>
            <div class="insights-list">
                ${topRated.length ? topRated.slice(0, uiState.tab === 'overview' ? 5 : 25).map((it, i) => window._buildInsightsProductRowHtml(it, 'rated', i)).join('') : '<div style="padding:14px; text-align:center; color:#64748B; font-size:0.8rem;">No customer ratings submitted yet.</div>'}
            </div>
        </div>
    `;

    const bestSellingBlock = `
        <div class="insights-subcard">
            <h5><span><i class="fa-solid fa-fire text-danger"></i> Best / Large Selling Items</span><span style="font-size:0.72rem; color:#64748B;">${topSelling.length} selling</span></h5>
            <div class="insights-list">
                ${topSelling.length ? topSelling.slice(0, uiState.tab === 'overview' ? 5 : 25).map((it, i) => window._buildInsightsProductRowHtml(it, 'selling', i)).join('') : '<div style="padding:14px; text-align:center; color:#64748B; font-size:0.8rem;">No active/delivered sales recorded yet.</div>'}
            </div>
        </div>
    `;

    const feedbackBlock = `
        <div class="insights-subcard" style="grid-column: 1 / -1;">
            <h5>
                <span><i class="fa-solid fa-comments text-primary"></i> Customer Feedback &amp; Reviews (${filteredFeedback.length})</span>
                <span style="display:inline-flex; gap:4px; flex-wrap:wrap;">
                    <button type="button" class="insights-tab-btn ${uiState.starFilter === 'all' ? 'active' : ''}" style="padding:3px 8px; font-size:0.7rem;" onclick="window.setInsightsFeedbackFilter('${containerId}', 'all')">All</button>
                    <button type="button" class="insights-tab-btn ${uiState.starFilter === '5' ? 'active' : ''}" style="padding:3px 8px; font-size:0.7rem;" onclick="window.setInsightsFeedbackFilter('${containerId}', '5')">5★</button>
                    <button type="button" class="insights-tab-btn ${uiState.starFilter === '4plus' ? 'active' : ''}" style="padding:3px 8px; font-size:0.7rem;" onclick="window.setInsightsFeedbackFilter('${containerId}', '4plus')">4★+</button>
                    <button type="button" class="insights-tab-btn ${uiState.starFilter === 'low' ? 'active' : ''}" style="padding:3px 8px; font-size:0.7rem;" onclick="window.setInsightsFeedbackFilter('${containerId}', 'low')">≤3★ Alert</button>
                </span>
            </h5>
            <div class="insights-list">
                ${filteredFeedback.length ? filteredFeedback.slice(0, uiState.tab === 'overview' ? 6 : 50).map(fb => {
                    const sNum = Math.max(1, Math.min(5, Math.round(Number(fb.rating || 0))));
                    const starsHtml = '<i class="fa-solid fa-star" style="color:#F59E0B;"></i>'.repeat(sNum) + '<i class="fa-regular fa-star" style="color:#CBD5E1;"></i>'.repeat(5 - sNum);
                    const dStr = fb.updated_at ? new Date(fb.updated_at).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' }) : '';
                    const safePid = String(fb.product_id || '').replace(/'/g, "\\'");
                    const safeRid = String(fb.id || '').replace(/'/g, "\\'");
                    return `
                        <div class="insights-feedback-card">
                            <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; flex-wrap:wrap; margin-bottom:4px;">
                                <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                                    <strong style="font-size:0.82rem; color:#0F172A;">${esc(isMandiView ? 'Customer' : fb.reviewer_name)}</strong>
                                    ${fb.verified_purchase ? '<span class="qv-verified-badge"><i class="fa-solid fa-circle-check"></i> Verified Buyer</span>' : ''}
                                    <span style="font-size:0.74rem; color:#059669; font-weight:700;">on ${esc(fb.product_title)}</span>
                                    <span style="font-size:0.7rem; background:#EFF6FF; color:#1D4ED8; padding:1px 6px; border-radius:6px; font-weight:700;">${esc(fb.supplier_name)}</span>
                                </div>
                                <div style="display:flex; align-items:center; gap:6px;">
                                    <span style="font-size:0.74rem; color:#64748B;">${starsHtml} ${dStr ? `• ${dStr}` : ''}</span>
                                    ${isAdminUser ? `<button type="button" onclick="window.adminRemoveInsightFeedback('${safePid}', '${safeRid}', '${containerId}')" title="Admin: Remove review" style="border:1px solid #FECACA; background:#FEF2F2; color:#DC2626; border-radius:6px; padding:2px 7px; font-size:0.68rem; font-weight:700; cursor:pointer;">Remove</button>` : ''}
                                </div>
                            </div>
                            <div style="font-size:0.8rem; color:#334155;">
                                ${fb.review ? `"${esc(fb.review)}"` : `<em>Rated ${sNum}/5 stars (no written comment)</em>`}
                            </div>
                        </div>
                    `;
                }).join('') : '<div style="padding:14px; text-align:center; color:#64748B; font-size:0.8rem;">No matching customer feedback yet.</div>'}
            </div>
        </div>
    `;

    let bodyHtml = '';
    if (uiState.tab === 'rated') {
        bodyHtml = `<div class="insights-split-grid">${highRatedBlock}</div>`;
    } else if (uiState.tab === 'selling') {
        bodyHtml = `<div class="insights-split-grid">${bestSellingBlock}</div>`;
    } else if (uiState.tab === 'feedback') {
        bodyHtml = `<div class="insights-split-grid">${feedbackBlock}</div>`;
    } else {
        bodyHtml = `<div class="insights-split-grid">${highRatedBlock}${bestSellingBlock}${feedbackBlock}</div>`;
    }

    el.innerHTML = `
        <div class="insights-head-row">
            <div>
                <h4 style="margin:0; font-size:1rem; font-weight:800; color:#0F172A; display:flex; align-items:center; gap:7px; flex-wrap:wrap;">
                    <i class="fa-solid fa-award text-warning"></i> Customer Ratings, Feedback &amp; Best Sellers
                    <span class="badge" style="background:#ECFDF5; color:#065F46; border:1px solid #A7F3D0; font-size:0.7rem; padding:2px 8px; border-radius:999px;">${esc(data.scope || 'All Stores')}</span>
                </h4>
                <span style="font-size:0.76rem; color:#64748B;">Live product ratings, customer reviews &amp; highest selling items from orders</span>
            </div>
            <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                ${storePickerHtml}
            </div>
        </div>

        <div class="insights-kpi-row">
            <div class="insights-kpi-box">
                <div class="kpi-lbl">Avg Customer Rating</div>
                <div class="kpi-val" style="color:#B45309;">${sum.total_reviews > 0 ? `${Number(sum.average_rating).toFixed(1)} ★` : '—'}</div>
                <div class="kpi-sub">${sum.total_reviews || 0} total review${(sum.total_reviews || 0) === 1 ? '' : 's'}</div>
            </div>
            <div class="insights-kpi-box">
                <div class="kpi-lbl">Rated Products</div>
                <div class="kpi-val">${sum.rated_products_count || 0}</div>
                <div class="kpi-sub">Products with feedback</div>
            </div>
            <div class="insights-kpi-box">
                <div class="kpi-lbl">Highest Rated Item</div>
                <div class="kpi-val" title="${esc(sum.highest_rated_title || 'N/A')}">${esc(sum.highest_rated_title || 'N/A')}</div>
                <div class="kpi-sub">${sum.highest_rated_score > 0 ? `${Number(sum.highest_rated_score).toFixed(1)} ★ customer score` : 'Awaiting first rating'}</div>
            </div>
            <div class="insights-kpi-box">
                <div class="kpi-lbl">Large / Best Selling</div>
                <div class="kpi-val" title="${esc(sum.top_selling_title || 'N/A')}">${esc(sum.top_selling_title || 'N/A')}</div>
                <div class="kpi-sub">${sum.top_selling_units || 0} sold${isMandiView ? '' : ` • ₹${Math.round(sum.top_selling_revenue || 0)}`}</div>
            </div>
        </div>

        <div class="insights-tabs-row">
            ${tabBtn('overview', 'Overview', 'fa-solid fa-layer-group')}
            ${tabBtn('rated', `High Rated (${topRated.length})`, 'fa-solid fa-star')}
            ${tabBtn('selling', `Best Sellers (${topSelling.length})`, 'fa-solid fa-fire')}
            ${tabBtn('feedback', `Customer Feedback (${rawFeedback.length})`, 'fa-solid fa-comments')}
        </div>

        ${bodyHtml}
    `;
};

window.loadAdminProductInsights = async function() {
    const st = window._insightsPanelUiState['adminProductInsightsSection'] || {};
    const data = await window.fetchProductInsights(st.store || '');
    if (data) window.renderInsightsPanel('adminProductInsightsSection', data, { isAdmin: true });
};

window.loadSupplierDashboardInsights = async function() {
    const isAdminUser = Boolean(state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin'));
    const st = window._insightsPanelUiState['supplierDashboardInsightsWrap'] || {};
    const data = await window.fetchProductInsights(isAdminUser ? (st.store || '') : '');
    if (!data) return;
    const sum = data.summary || {};
    const ratEl = document.getElementById('statSupplierAvgRating');
    const ratSub = document.getElementById('statSupplierRatingSub');
    const soldEl = document.getElementById('statSupplierUnitsSold');
    const soldSub = document.getElementById('statSupplierTopSellerSub');
    if (ratEl) ratEl.textContent = sum.total_reviews > 0 ? `${Number(sum.average_rating).toFixed(1)} ★` : '—';
    if (ratSub) ratSub.textContent = `${sum.total_reviews || 0} review${(sum.total_reviews || 0) === 1 ? '' : 's'}`;
    if (soldEl) soldEl.textContent = `${sum.total_units_sold || 0}`;
    if (soldSub) soldSub.textContent = sum.top_selling_units > 0 ? `Top: ${sum.top_selling_title} (${sum.top_selling_units})` : 'No sales yet';

    window.renderInsightsPanel('supplierDashboardInsightsWrap', data, { isAdmin: isAdminUser });
    if (typeof window.renderFilteredSupplierProductsList === 'function') {
        window.renderFilteredSupplierProductsList();
    }
};

window.loadSupplierAnalyticsInsights = async function() {
    const isAdminUser = Boolean(state.currentUser && (state.currentUser.role === 'admin' || state.currentUser.role === 'sub_admin'));
    const data = await window.fetchProductInsights('');
    if (!data) return;
    const sum = data.summary || {};
    const avgEl = document.getElementById('supplierStatAvgRating');
    const subEl = document.getElementById('supplierStatReviewsSub');
    if (avgEl) avgEl.textContent = sum.total_reviews > 0 ? `${Number(sum.average_rating).toFixed(1)} ★` : '—';
    if (subEl) subEl.textContent = `${sum.total_reviews || 0} Customer Review${(sum.total_reviews || 0) === 1 ? '' : 's'}`;
    window.renderInsightsPanel('supplierAnalyticsInsightsSection', data, { isAdmin: isAdminUser });
};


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

    if (typeof window.ensureChartJsLoaded === 'function') {
        try { await window.ensureChartJsLoaded(); } catch (_) {}
    }
    await fetchOrdersFromAPI();
    await window.loadSupplierAnalyticsInsights();
    renderSupplierAnalyticsDashboard();
};

window.closeSupplierAnalyticsModal = function() {
    closeModals();
    if (document.fullscreenElement) {
        try { document.exitFullscreen(); } catch(e){}
    }
};

window.refreshSupplierAnalyticsCharts = async function() {
    if (typeof window.ensureChartJsLoaded === 'function') {
        try { await window.ensureChartJsLoaded(); } catch (_) {}
    }
    await fetchOrdersFromAPI();
    await window.loadSupplierAnalyticsInsights();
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
    const isMandiView = typeof window.isMandiRestrictedView === 'function' && window.isMandiRestrictedView();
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

        if (st === 'Cancelled') return;

        // Filter items to ONLY items supplied by this supplier
        const items = isSupplier ? (o.items || []).filter(i => isItemFromSupplier(i)) : (o.items || []);

        items.forEach(i => {
            const basePid = String(i.baseProductId || i.product_id || i.id || '').replace(/__v_.*$/, '');
            if (basePid.startsWith('parchi') || i.is_parchi) return;
            const pTitle = i.baseTitle || i.title || i.name || 'Kirana Product';
            const qty = parseInt(i.qty || i.quantity || 1);
            const price = parseFloat(i.price || 0);
            const lineTotal = qty * price;

            totalRevenue += lineTotal;

            if (!productMetricsMap[pTitle]) {
                productMetricsMap[pTitle] = {
                    productId: basePid,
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

    if (revEl) {
        revEl.textContent = isMandiView ? '—' : `₹${totalRevenue.toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
        if (revEl.parentElement) revEl.parentElement.style.display = isMandiView ? 'none' : '';
    }
    if (totOrdEl) totOrdEl.textContent = `${supplierOrders.length} Orders`;
    if (compOrdEl) compOrdEl.textContent = `${completedCount} Completed (${supplierOrders.length ? Math.round((completedCount/supplierOrders.length)*100) : 0}%)`;
    if (cancOrdEl) cancOrdEl.textContent = `${cancelledCount} Cancelled`;
    if (chanEl) chanEl.textContent = `${onlineCount} Online / ${offlineCount} Offline`;

    // Render Product Performance Table with live Rating & Latest Feedback
    const tableBody = document.getElementById('supplierProductTableBody');
    if (tableBody) {
        const tbl = tableBody.closest('table');
        const revTh = tbl ? tbl.querySelector('thead th:nth-child(5)') : null;
        if (revTh) revTh.style.display = isMandiView ? 'none' : '';
        const insById = window._productInsightsById || {};
        const esc = window._escapeRatingText || (s => String(s || ''));
        const sortedProducts = Object.values(productMetricsMap).sort((a,b) => b.unitsSold - a.unitsSold || b.revenue - a.revenue);
        tableBody.innerHTML = sortedProducts.map(p => {
            const ins = insById[p.productId] || null;
            const avgR = ins ? Number(ins.average_rating || 0) : 0;
            const rCnt = ins ? Number(ins.reviews_count || 0) : 0;
            const fbNote = ins && ins.latest_review ? `"${esc(ins.latest_review.slice(0, 65))}"` : '';
            const ratCell = rCnt > 0
                ? `<span class="sup-metric-pill-rating">⭐ ${avgR.toFixed(1)} (${rCnt})</span>${fbNote ? `<div style="font-size:0.72rem; color:#475569; margin-top:2px;">${fbNote}</div>` : ''}`
                : `<span style="color:#94A3B8; font-size:0.76rem;">No ratings yet</span>`;
            return `
                <tr style="border-bottom: 1px solid #E2E8F0;">
                    <td style="padding: 10px; font-weight: 700; color: #0F172A;">${esc(p.title)}</td>
                    <td style="padding: 10px; color: #475569;">${esc(p.category)}</td>
                    <td style="padding: 10px; color: #334155; font-weight: 600;">${p.unitsSold} units</td>
                    <td style="padding: 10px; color: #059669; font-weight: 600;">${p.completedOrders} orders</td>
                    ${isMandiView ? '' : `<td style="padding: 10px; font-weight: 700; color: #047857;">₹${p.revenue.toFixed(2)}</td>`}
                    <td style="padding: 10px;">${ratCell}</td>
                </tr>
            `;
        }).join('') || `<tr><td colspan="${isMandiView ? 5 : 6}" style="padding: 14px; text-align: center; color: #64748B;">No product sales recorded yet for your supplier account.</td></tr>`;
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

// --- Extracted Module: admin_wallet ---
// ADMIN WALLET CONTROL CENTER
window.openAdminWalletModal = async function() {
    closeModals();
    const overlay = document.getElementById('adminWalletOverlay');
    const modal = document.getElementById('adminWalletModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');
    document.body.classList.add('modal-open');

    // Immediately populate grouped Customers & Suppliers dropdown from local cache just like Push Notifications
    window.populateAdminWalletUsersDropdown('');
    window.onAdminWalletTargetModeChange();
    window.updateAdminWalletSendPreview();

    await Promise.all([
        window.refreshAdminWalletOverview(),
        window.loadAdminWalletUsers('')
    ]);
};

window.refreshAdminWalletOverview = async function() {
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/wallet/overview`, {
            headers: window._getWalletAuthHeaders()
        }, 8000);
        if (!res || !res.ok) return;
        const data = await res.json();
        const st = data.stats || {};
        const cfg = data.config || {};

        const setTxt = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
        setTxt('admWalletKpiActive', `${st.active_spendable_coins || 0} Coins (₹${st.active_spendable_rupees || 0})`);
        setTxt('admWalletKpiPending', `${st.pending_coins || 0} Coins (₹${st.pending_rupees || 0})`);
        setTxt('admWalletKpiRedeemed', `${st.redeemed_month_coins || 0} Coins (₹${st.redeemed_month_rupees || 0})`);
        setTxt('admWalletKpiLoose', `${st.loose_change_coins || 0} Coins (₹${st.loose_change_rupees || 0})`);

        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
        const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };
        setChk('wCfgEnabled', cfg.is_enabled);
        setVal('wCfgCoinsPerRupee', cfg.coins_per_rupee ?? 10);
        setVal('wCfgFoodPct', cfg.food_cashback_percent ?? 5);
        setVal('wCfgFoodMax', cfg.food_max_rupees_per_order ?? 25);
        setVal('wCfgKiranaPct', cfg.kirana_cashback_percent ?? 2);
        setVal('wCfgKiranaMax', cfg.kirana_max_rupees_per_order ?? 15);
        setVal('wCfgMinRedeem', cfg.min_order_value_redeem ?? 199);
        setVal('wCfgMaxRedeemPct', cfg.max_redeem_percent ?? 15);
        setVal('wCfgMaxRedeemRs', cfg.max_redeem_rupees_per_order ?? 30);
        setVal('wCfgExpiryDays', cfg.coin_expiry_days ?? 60);
        setVal('wCfgSignupBonus', cfg.signup_bonus_coins ?? 100);
        setVal('wCfgP2pMin', cfg.p2p_min_transfer_coins ?? 50);
        setVal('wCfgP2pDailyCap', cfg.p2p_daily_limit_coins ?? 200);
        setChk('wCfgOnlyDelivered', cfg.credit_only_after_delivered);
        setChk('wCfgExcludeDeals', cfg.exclude_deal_items);
        setChk('wCfgExcludeMandi', cfg.exclude_mandi_earn);
        setChk('wCfgAllowStack', cfg.allow_stacking_with_coupon);
        setChk('wCfgAutoRefund', cfg.auto_refund_on_cancel);
        setChk('wCfgAllowP2p', cfg.allow_p2p_transfer);
        setChk('wCfgP2pRequireDelivered', cfg.p2p_require_delivered_order);

        const lEl = document.getElementById('adminWalletRecentLedger');
        if (lEl) {
            const txns = Array.isArray(data.recent_transactions) ? data.recent_transactions : [];
            lEl.innerHTML = txns.map(t => {
                const delta = Number(t.coins_delta || 0);
                const sign = delta > 0 ? '+' : '';
                const col = delta >= 0 ? '#047857' : '#DC2626';
                return `
                    <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; padding:7px 10px; background:#F8FAFC; border:1px solid #E2E8F0; border-radius:8px; font-size:0.78rem;">
                        <div>
                            <strong style="color:#0F172A;">@${t.user_key}</strong> • <span style="color:#475569; font-weight:700;">${t.txn_type}</span>
                            <div style="font-size:0.71rem; color:#64748B;">${t.note || ''}</div>
                        </div>
                        <div style="text-align:right; font-weight:800; color:${col}; white-space:nowrap;">
                            ${sign}${delta} Coins (₹${t.rupees_value || 0})
                            <div style="font-size:0.68rem; color:#64748B; font-weight:600;">${String(t.created_at || '').slice(0, 16).replace('T', ' ')}</div>
                        </div>
                    </div>
                `;
            }).join('') || '<div style="font-size:0.8rem; color:#64748B;">No wallet transactions recorded yet.</div>';
        }
    } catch (err) {
        console.warn('[ADMIN WALLET OVERVIEW ERR]:', err);
    }
};

window.populateAdminWalletUsersDropdown = function(searchOverride = null) {
    const select = document.getElementById('adminWalletUserSelect');
    if (!select) return;

    const prevValue = select.value;
    const searchIn = document.getElementById('adminWalletUserSearch');
    const searchTerm = (searchOverride !== null ? String(searchOverride) : (searchIn ? searchIn.value : '')).trim().toLowerCase();

    // Index balances from server response if already fetched
    const balByUname = {};
    if (Array.isArray(window._adminWalletUsersList)) {
        window._adminWalletUsersList.forEach(u => {
            const k = String(u.username || '').trim().toLowerCase();
            if (k) balByUname[k] = u;
        });
    }

    // Merge server wallet list + registeredUsers cache so ALL Customers & Suppliers appear immediately
    const mergedMap = new Map();
    const pushUser = (u) => {
        if (!u || !u.username) return;
        const k = String(u.username).trim().toLowerCase();
        if (!k) return;
        const role = String(u.role || 'customer').toLowerCase();
        if (role === 'admin' || role === 'sub_admin') return;
        const prev = mergedMap.get(k) || {};
        const b = balByUname[k] || {};
        mergedMap.set(k, {
            username: u.username,
            full_name: u.full_name || prev.full_name || u.username,
            supplier_company_name: u.supplier_company_name || prev.supplier_company_name || '',
            phone: u.phone || prev.phone || '',
            role: role || prev.role || 'customer',
            spendable_coins: b.spendable_coins !== undefined ? b.spendable_coins : (u.spendable_coins ?? prev.spendable_coins ?? 0),
            spendable_rupees: b.spendable_rupees !== undefined ? b.spendable_rupees : (u.spendable_rupees ?? prev.spendable_rupees ?? 0),
        });
    };

    if (Array.isArray(window._adminWalletUsersList)) {
        window._adminWalletUsersList.forEach(pushUser);
    }
    if (typeof registeredUsers !== 'undefined' && Array.isArray(registeredUsers)) {
        registeredUsers.slice().reverse().forEach(pushUser);
    }

    const suppliers = [];
    const riders = [];
    const customers = [];

    mergedMap.forEach(u => {
        const uName = u.username || '';
        const dispName = u.supplier_company_name || u.full_name || uName;
        const phoneTxt = u.phone ? ` • ${u.phone}` : '';
        const balTxt = ` — Bal: ${u.spendable_coins || 0} Coins (₹${u.spendable_rupees || 0})`;
        const role = (u.role || 'customer').toLowerCase();
        const searchHay = `${dispName} ${uName} ${u.phone || ''}`.toLowerCase();

        if (role === 'supplier') {
            suppliers.push({ username: uName, label: `🍳 ${dispName} (@${uName}${phoneTxt})${balTxt}`, searchHay });
        } else if (role === 'rider' || role === 'delivery') {
            riders.push({ username: uName, label: `🛵 ${dispName} (@${uName}${phoneTxt})${balTxt}`, searchHay });
        } else {
            customers.push({ username: uName, label: `🛒 ${dispName} (@${uName}${phoneTxt})${balTxt}`, searchHay });
        }
    });

    select.innerHTML = '<option value="">-- Click to Select Customer / Supplier --</option>';

    const appendGroup = (groupLabel, items) => {
        const filtered = !searchTerm ? items : items.filter(it => it.searchHay.includes(searchTerm));
        if (filtered.length === 0) return;
        const grp = document.createElement('optgroup');
        grp.label = groupLabel;
        filtered.forEach(item => {
            const opt = document.createElement('option');
            opt.value = item.username;
            opt.textContent = item.label;
            grp.appendChild(opt);
        });
        select.appendChild(grp);
    };

    appendGroup('--- Partner Suppliers (Kirana & Food) ---', suppliers);
    appendGroup('--- Delivery Riders ---', riders);
    appendGroup('--- Registered Customers (Newest First) ---', customers);

    if (prevValue && Array.from(select.options).some(o => o.value === prevValue)) {
        select.value = prevValue;
    } else if (searchTerm && select.options.length > 1) {
        select.selectedIndex = 1;
    }
};

window.loadAdminWalletUsers = async function(q = '') {
    try {
        // Also refresh registeredUsers via syncUsersWithAPI if empty so dropdown mirrors Push Alerts completely
        if ((!Array.isArray(registeredUsers) || registeredUsers.length === 0) && typeof syncUsersWithAPI === 'function') {
            await syncUsersWithAPI().catch(() => {});
            window.populateAdminWalletUsersDropdown(q);
        }
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/wallet/users?q=${encodeURIComponent(q || '')}`, {
            headers: window._getWalletAuthHeaders()
        }, 15000);
        if (!res || !res.ok) return;
        const data = await res.json();
        window._adminWalletUsersList = Array.isArray(data.users) ? data.users : [];
        window.populateAdminWalletUsersDropdown(q);
    } catch (err) {
        console.warn('[ADMIN WALLET USERS ERR]:', err);
        window.populateAdminWalletUsersDropdown(q);
    }
};

window.onAdminWalletUserSearchInput = function(val) {
    // Filter dropdown instantly on every keystroke, then sync latest server matches
    window.populateAdminWalletUsersDropdown(val);
    if (window._adminWalletSearchTimer) clearTimeout(window._adminWalletSearchTimer);
    window._adminWalletSearchTimer = setTimeout(() => {
        window.loadAdminWalletUsers(val);
    }, 220);
};

window.onAdminWalletTargetModeChange = function() {
    const mode = (document.getElementById('adminWalletTargetMode') || {}).value || 'specific_user';
    const wrap = document.getElementById('adminWalletSpecificUserWrap');
    if (wrap) wrap.classList.toggle('hidden', mode !== 'specific_user');
};

window.updateAdminWalletSendPreview = function() {
    const coins = parseInt((document.getElementById('adminWalletSendCoins') || {}).value || '0', 10);
    const cpr = Math.max(1, parseInt((document.getElementById('wCfgCoinsPerRupee') || {}).value || '10', 10));
    const prev = document.getElementById('adminWalletSendRupeePreview');
    if (prev) prev.textContent = `(= ₹${(coins / cpr).toFixed(2)})`;
    const act = (document.getElementById('adminWalletSendAction') || {}).value || 'promo';
    const minEl = document.getElementById('adminWalletSendMinOrder');
    if (minEl) minEl.disabled = (act !== 'promo');
};

window.handleAdminWalletSend = async function(e) {
    if (e && e.preventDefault) e.preventDefault();
    const targetMode = (document.getElementById('adminWalletTargetMode') || {}).value || 'specific_user';
    const targetUsername = (document.getElementById('adminWalletUserSelect') || {}).value || '';
    const coins = parseInt((document.getElementById('adminWalletSendCoins') || {}).value || '0', 10);
    const actionType = (document.getElementById('adminWalletSendAction') || {}).value || 'promo';
    const minOrder = parseFloat((document.getElementById('adminWalletSendMinOrder') || {}).value || '0') || 0;
    const expiryDaysVal = parseInt((document.getElementById('adminWalletSendExpiryDays') || {}).value || '0', 10);
    const reason = ((document.getElementById('adminWalletSendReason') || {}).value || '').trim();
    const sendPush = Boolean((document.getElementById('adminWalletSendPush') || {}).checked);

    if (targetMode === 'specific_user' && !targetUsername) {
        showToast('Please select a customer first!', 'warning');
        return;
    }

    const btn = document.getElementById('adminWalletSendSubmitBtn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/wallet/send`, {
            method: 'POST',
            headers: window._getWalletAuthHeaders(),
            body: JSON.stringify({
                target_mode: targetMode,
                target_username: targetUsername || null,
                coins,
                action_type: actionType,
                min_order_amount: actionType === 'promo' ? minOrder : 0,
                expiry_days: expiryDaysVal > 0 ? expiryDaysVal : null,
                reason,
                send_push: sendPush
            })
        }, 12000);
        const data = await (res ? res.json().catch(() => ({})) : {});
        if (res && res.ok) {
            showToast(`🪙 Updated wallet for ${data.updated_count} user(s) (${data.coins} Coins / ₹${data.rupees})!`, 'success');
            await Promise.all([
                window.refreshAdminWalletOverview(),
                window.loadAdminWalletUsers((document.getElementById('adminWalletUserSearch') || {}).value || '')
            ]);
        } else {
            showToast(data.detail || 'Could not update wallet.', 'error');
        }
    } catch (err) {
        showToast('Error sending wallet coins.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
};

window.saveAdminWalletConfig = async function(e) {
    if (e && e.preventDefault) e.preventDefault();
    const payload = {
        is_enabled: Boolean(document.getElementById('wCfgEnabled')?.checked),
        coins_per_rupee: Math.max(1, parseInt(_numSettingOr(document.getElementById('wCfgCoinsPerRupee')?.value, 10), 10)),
        food_cashback_percent: _numSettingOr(document.getElementById('wCfgFoodPct')?.value, 0),
        food_max_rupees_per_order: _numSettingOr(document.getElementById('wCfgFoodMax')?.value, 0),
        kirana_cashback_percent: _numSettingOr(document.getElementById('wCfgKiranaPct')?.value, 0),
        kirana_max_rupees_per_order: _numSettingOr(document.getElementById('wCfgKiranaMax')?.value, 0),
        min_order_value_redeem: _numSettingOr(document.getElementById('wCfgMinRedeem')?.value, 199),
        max_redeem_percent: _numSettingOr(document.getElementById('wCfgMaxRedeemPct')?.value, 15),
        max_redeem_rupees_per_order: _numSettingOr(document.getElementById('wCfgMaxRedeemRs')?.value, 30),
        coin_expiry_days: Math.max(1, parseInt(_numSettingOr(document.getElementById('wCfgExpiryDays')?.value, 60), 10)),
        signup_bonus_coins: Math.max(0, parseInt(_numSettingOr(document.getElementById('wCfgSignupBonus')?.value, 0), 10)),
        referral_bonus_coins: 200,
        credit_only_after_delivered: Boolean(document.getElementById('wCfgOnlyDelivered')?.checked),
        exclude_deal_items: Boolean(document.getElementById('wCfgExcludeDeals')?.checked),
        exclude_mandi_earn: Boolean(document.getElementById('wCfgExcludeMandi')?.checked),
        allow_stacking_with_coupon: Boolean(document.getElementById('wCfgAllowStack')?.checked),
        auto_refund_on_cancel: Boolean(document.getElementById('wCfgAutoRefund')?.checked),
        allow_p2p_transfer: Boolean(document.getElementById('wCfgAllowP2p')?.checked),
        p2p_min_transfer_coins: Math.max(1, parseInt(_numSettingOr(document.getElementById('wCfgP2pMin')?.value, 50), 10)),
        p2p_daily_limit_coins: Math.max(1, parseInt(_numSettingOr(document.getElementById('wCfgP2pDailyCap')?.value, 200), 10)),
        p2p_require_delivered_order: Boolean(document.getElementById('wCfgP2pRequireDelivered')?.checked),
    };
    const btn = document.getElementById('adminWalletSaveCfgBtn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/wallet/config`, {
            method: 'PUT',
            headers: window._getWalletAuthHeaders(),
            body: JSON.stringify(payload)
        }, 9000);
        if (res && res.ok) {
            showToast('💾 Wallet & Coins settings saved!', 'success');
            await window.refreshAdminWalletOverview();
            if (typeof window.fetchMyWalletSummary === 'function') window.fetchMyWalletSummary(true);
        } else {
            const errD = await (res ? res.json().catch(() => ({})) : {});
            showToast(errD.detail || 'Could not save wallet settings.', 'error');
        }
    } catch (err) {
        showToast('Error saving wallet settings.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
};

// --- Extracted Module: bulk_price_and_commission ---
// ==============================================================================
// 📈 ADMIN BULK CATEGORY / ALL-ITEMS PRICE & OFFER ADJUSTER (+ UNDO)
// ==============================================================================
window._bulkPriceState = {
    scope: 'category',
    action: 'increase',
    unit: 'percent',
    hasUndo: false,
    undoSummary: ''
};

function _getBulkAuthToken() {
    return sessionStorage.getItem('dropzyy_auth_token')
        || localStorage.getItem('dropzyy_auth_token')
        || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : '')
        || '';
}

window._populateBulkPriceDropdowns = function() {
    const catSel = document.getElementById('bulkPriceCategorySelect');
    const storeSel = document.getElementById('bulkPriceStoreSelect');
    const pool = Array.isArray(state.products) ? state.products : [];

    if (catSel) {
        const prev = catSel.value;
        const counts = new Map();
        pool.forEach(p => {
            if (!p) return;
            const c = String(p.category || '').trim().toLowerCase();
            if (c) counts.set(c, (counts.get(c) || 0) + 1);
        });
        const labelMap = new Map();
        (typeof CATEGORIES !== 'undefined' ? CATEGORIES : []).forEach(c => {
            if (c && c.id && c.id !== 'all') labelMap.set(String(c.id).toLowerCase(), c.name);
        });
        const escFn = window._escapeSlotHtml || (v => String(v || '').replace(/[&<>"']/g, ''));
        const keys = Array.from(counts.keys()).sort();
        catSel.innerHTML = keys.map(k => {
            const nice = labelMap.get(k) || k.replace(/_/g, ' ').replace(/\b\w/g, ch => ch.toUpperCase());
            return `<option value="${escFn(k)}">${escFn(nice)} (${counts.get(k)} items)</option>`;
        }).join('') || '<option value="oil">Oil & Masala</option>';
        if (prev && keys.includes(prev)) catSel.value = prev;
    }

    if (storeSel) {
        const prevS = storeSel.value || 'all';
        const partnerNames = new Set();
        pool.forEach(p => {
            if (!p) return;
            const pid = String(p.id || '');
            const sn = String(p.supplier_company_name || p.supplier_name || '').trim();
            if (!sn) return;
            if (typeof window.isPlatformDirectName === 'function' && window.isPlatformDirectName(sn)) return;
            if (pid.startsWith('km_') || /^k([1-9]|1[0-2])$/.test(pid)) return;
            partnerNames.add(sn);
        });
        const escFn = window._escapeSlotHtml || (v => String(v || '').replace(/[&<>"']/g, ''));
        const extraOpts = Array.from(partnerNames).sort().map(n => `<option value="${escFn(n)}">🍴 ${escFn(n)}</option>`).join('');
        storeSel.innerHTML = `<option value="all">🏪 All Matching Stores</option><option value="direct_kirana">🛍️ Dropzyy Direct Kirana Only</option>${extraOpts}`;
        if ([...storeSel.options].some(o => o.value === prevS)) storeSel.value = prevS;
    }
};

window.refreshBulkUndoStatus = async function() {
    const token = _getBulkAuthToken();
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/products/bulk-price-status?_t=${Date.now()}`, {
            headers: token ? { 'Authorization': `Bearer ${token}` } : {}
        }, 8000);
        if (res && res.ok) {
            const data = await res.json();
            window._bulkPriceState.hasUndo = Boolean(data && data.has_undo);
            window._bulkPriceState.undoSummary = String((data && data.summary) || '');
        }
    } catch (_) {}
    const btn = document.getElementById('bulkUndoBtn');
    const txt = document.getElementById('bulkUndoBtnText');
    if (btn) btn.disabled = !window._bulkPriceState.hasUndo;
    if (txt) {
        txt.textContent = window._bulkPriceState.hasUndo
            ? `Undo: ${window._bulkPriceState.undoSummary}`
            : 'No Recent Bulk Change to Undo';
    }
};

window.openAdminBulkPriceModal = async function() {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        showToast('Only administrators can adjust bulk category prices.', 'info');
        return;
    }
    if (typeof closeModals === 'function') closeModals();
    const overlay = document.getElementById('adminBulkPriceOverlay');
    const modal = document.getElementById('adminBulkPriceModal');
    if (overlay) overlay.classList.add('active');
    if (modal) modal.classList.add('active');

    window._populateBulkPriceDropdowns();
    window.setBulkPriceScope(window._bulkPriceState.scope || 'category', false);
    window.setBulkPriceAction(window._bulkPriceState.action || 'increase', false);
    window.setBulkPriceUnit(window._bulkPriceState.unit || 'percent', false);
    window.updateBulkPricePreview();
    await window.refreshBulkUndoStatus();
};

window.closeAdminBulkPriceModal = function() {
    document.getElementById('adminBulkPriceOverlay')?.classList.remove('active');
    document.getElementById('adminBulkPriceModal')?.classList.remove('active');
};

window.setBulkPriceScope = function(scope, reRender = true) {
    const clean = ['all_items', 'all_grocery', 'category'].includes(scope) ? scope : 'category';
    window._bulkPriceState.scope = clean;
    ['all_items', 'all_grocery', 'category'].forEach(k => {
        document.getElementById(`bulkScopeBtn_${k}`)?.classList.toggle('active', k === clean);
    });
    const catRow = document.getElementById('bulkCategoryPickerRow');
    if (catRow) catRow.style.display = clean === 'category' ? 'block' : 'none';
    if (reRender) window.updateBulkPricePreview();
};

window.setBulkPriceAction = function(action, reRender = true) {
    const clean = action === 'discount' ? 'discount' : 'increase';
    window._bulkPriceState.action = clean;
    document.getElementById('bulkActionBtn_increase')?.classList.toggle('active', clean === 'increase');
    document.getElementById('bulkActionBtn_discount')?.classList.toggle('active', clean === 'discount');
    if (reRender) window.updateBulkPricePreview();
};

window.setBulkPriceUnit = function(unit, reRender = true) {
    const clean = unit === 'rupees' ? 'rupees' : 'percent';
    window._bulkPriceState.unit = clean;
    document.getElementById('bulkUnitBtn_percent')?.classList.toggle('active', clean === 'percent');
    document.getElementById('bulkUnitBtn_rupees')?.classList.toggle('active', clean === 'rupees');
    if (reRender) window.updateBulkPricePreview();
};

window.applyBulkPricePreset = function(unit, val) {
    window.setBulkPriceUnit(unit, false);
    const inp = document.getElementById('bulkPriceValueInput');
    if (inp) inp.value = String(val);
    window.updateBulkPricePreview();
};

function _computeBulkPreviewPricing(oldP, oldM, action, unit, val, roundRupee, adjustMrp) {
    const curP = Math.max(1, Number(oldP) || 1);
    const curM = Math.max(curP, Number(oldM) || curP);
    const delta = unit === 'percent' ? curP * (val / 100) : val;
    const rawNew = action === 'increase' ? (curP + delta) : (curP - delta);
    const newP = roundRupee ? Math.max(1, Math.round(rawNew)) : Math.round(Math.max(1, rawNew) * 100) / 100;
    const newM = adjustMrp ? Math.max(curM, newP) : curM;
    return { curP, curM, newP, newM };
}

function _getMatchingBulkPreviewProducts() {
    const pool = Array.isArray(state.products) ? state.products : [];
    const scope = window._bulkPriceState.scope;
    const catTarget = String(document.getElementById('bulkPriceCategorySelect')?.value || '').trim().toLowerCase();
    const storeScope = String(document.getElementById('bulkPriceStoreSelect')?.value || 'all').trim().toLowerCase();
    const includeOff = Boolean(document.getElementById('bulkIncludeOfflineChk')?.checked);

    return pool.filter(p => {
        if (!p) return false;
        if (!includeOff && p.is_online === false) return false;
        const pid = String(p.id || '');
        const sComp = String(p.supplier_company_name || '').trim();
        const sName = String(p.supplier_name || '').trim();
        const isDirect = Boolean(
            pid.startsWith('km_') || /^k([1-9]|1[0-2])$/.test(pid)
            || (typeof window.isPlatformDirectName === 'function' && window.isPlatformDirectName(sComp || sName))
        );
        if (storeScope === 'direct_kirana' && !isDirect) return false;
        if (storeScope !== 'all' && storeScope !== 'direct_kirana') {
            if (![sComp.toLowerCase(), sName.toLowerCase()].includes(storeScope)) return false;
        }
        const pCat = String(p.category || '').trim().toLowerCase();
        if (scope === 'all_items') return true;
        if (scope === 'all_grocery') {
            return typeof window.getProductStoreSegment === 'function' ? window.getProductStoreSegment(p) === 'kirana' : isDirect;
        }
        return !catTarget || pCat === catTarget;
    });
}

window.updateBulkPricePreview = function() {
    const scope = window._bulkPriceState.scope;
    const action = window._bulkPriceState.action;
    const unit = window._bulkPriceState.unit;
    const val = Math.max(0, Number(document.getElementById('bulkPriceValueInput')?.value || 0));
    const roundRupee = Boolean(document.getElementById('bulkRoundRupeeChk')?.checked);
    const adjustMrp = Boolean(document.getElementById('bulkAdjustMrpChk')?.checked);
    const matched = _getMatchingBulkPreviewProducts();

    const warnBanner = document.getElementById('bulkGlobalWarnBanner');
    const warnTxt = document.getElementById('bulkGlobalWarnText');
    if (warnBanner) {
        warnBanner.classList.toggle('hidden', scope === 'category');
        if (warnTxt && scope !== 'category') {
            const lbl = scope === 'all_items' ? 'Global All-Items Mode' : 'All Grocery Mode';
            warnTxt.textContent = `${lbl}: Updates all ${matched.length} matching products at once. You can undo in 1 click anytime.`;
        }
    }

    const sign = action === 'increase' ? '+' : '-';
    const valDisp = unit === 'percent' ? `${val}%` : `₹${val}`;
    const catSelect = document.getElementById('bulkPriceCategorySelect');
    const catNice = catSelect && catSelect.options[catSelect.selectedIndex]
        ? catSelect.options[catSelect.selectedIndex].text.replace(/\s*\(\d+\s*items\)$/i, '')
        : 'Selected Category';
    const scopeDisp = scope === 'all_items' ? 'ALL Items' : (scope === 'all_grocery' ? 'All Grocery Items' : catNice);

    const cntBadge = document.getElementById('bulkPreviewCountBadge');
    const titleEl = document.getElementById('bulkPreviewTitleText');
    const applyBtn = document.getElementById('bulkApplySubmitBtn');
    if (cntBadge) cntBadge.textContent = `${matched.length} item${matched.length === 1 ? '' : 's'}`;
    if (titleEl) titleEl.textContent = `Before → After Preview (${scopeDisp})`;
    if (applyBtn) {
        applyBtn.disabled = matched.length === 0 || val <= 0;
        applyBtn.innerHTML = `<i class="fa-solid fa-check"></i> Apply ${sign}${valDisp} to ${scopeDisp} (${matched.length} Items)`;
    }

    const tbody = document.getElementById('bulkPreviewTableBody');
    const noteEl = document.getElementById('bulkPreviewOverflowNote');
    const escFn = window._escapeSlotHtml || (v => String(v || '').replace(/[&<>"']/g, ''));

    if (!tbody) return;
    if (matched.length === 0) {
        tbody.innerHTML = '<tr><td colspan="5" style="text-align:center;color:#64748B;padding:18px;">No matching items in this filter.</td></tr>';
        if (noteEl) noteEl.style.display = 'none';
        return;
    }

    const previewSlice = matched.slice(0, 25);
    tbody.innerHTML = previewSlice.map(p => {
        const res = _computeBulkPreviewPricing(p.price, p.original_price, action, unit, val, roundRupee, adjustMrp);
        const diff = Math.round((res.newP - res.curP) * 100) / 100;
        const diffStr = diff >= 0 ? `+₹${diff}` : `-₹${Math.abs(diff)}`;
        return `
            <tr>
                <td>${escFn(p.title || 'Item')}</td>
                <td><span class="bulk-cat-pill">${escFn(p.category || '-')}</span></td>
                <td>₹${res.newM}</td>
                <td>₹${res.curP}</td>
                <td><strong>₹${res.newP}</strong> <span class="bulk-delta-pill ${action === 'discount' ? 'is-offer' : ''}">${escFn(diffStr)} / ${sign}${escFn(valDisp)}</span></td>
            </tr>
        `;
    }).join('');

    if (noteEl) {
        if (matched.length > previewSlice.length) {
            noteEl.style.display = 'block';
            noteEl.textContent = `Showing first ${previewSlice.length} items — all ${matched.length} matching products will be updated on Apply.`;
        } else {
            noteEl.style.display = 'none';
        }
    }
};

window.handleApplyBulkPrice = async function(e) {
    if (e) e.preventDefault();
    const val = Number(document.getElementById('bulkPriceValueInput')?.value || 0);
    if (val <= 0) {
        showToast('Please enter an amount greater than zero.', 'warning');
        return;
    }
    const payload = {
        scope: window._bulkPriceState.scope,
        category: document.getElementById('bulkPriceCategorySelect')?.value || null,
        store_scope: document.getElementById('bulkPriceStoreSelect')?.value || 'all',
        action: window._bulkPriceState.action,
        unit: window._bulkPriceState.unit,
        value: val,
        round_rupee: Boolean(document.getElementById('bulkRoundRupeeChk')?.checked),
        adjust_mrp_if_exceeded: Boolean(document.getElementById('bulkAdjustMrpChk')?.checked),
        include_offline: Boolean(document.getElementById('bulkIncludeOfflineChk')?.checked),
    };

    const btn = document.getElementById('bulkApplySubmitBtn');
    const token = _getBulkAuthToken();
    if (btn) btn.disabled = true;

    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/products/bulk-price-apply`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { 'Authorization': `Bearer ${token}` } : {})
            },
            body: JSON.stringify(payload)
        }, 20000);
        const data = await (res ? res.json().catch(() => ({})) : {});
        if (!res || !res.ok) {
            showToast(data.detail || 'Could not apply bulk price update.', 'error');
            return;
        }
        if (typeof fetchProductsFromAPI === 'function') await fetchProductsFromAPI();
        if (typeof renderProducts === 'function') renderProducts();
        if (typeof renderRestaurants === 'function') renderRestaurants();
        window._populateBulkPriceDropdowns();
        window.updateBulkPricePreview();
        await window.refreshBulkUndoStatus();
        showToast(`✅ Updated <strong>${data.updated_count}</strong> products (${data.summary || 'Success'})!`, 'success');
    } catch (err) {
        showToast('Network error applying bulk prices.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
};

window.handleUndoBulkPrice = async function() {
    const btn = document.getElementById('bulkUndoBtn');
    const token = _getBulkAuthToken();
    if (btn) btn.disabled = true;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/products/bulk-price-undo`, {
            method: 'POST',
            headers: token ? { 'Authorization': `Bearer ${token}` } : {}
        }, 20000);
        const data = await (res ? res.json().catch(() => ({})) : {});
        if (!res || !res.ok) {
            showToast(data.detail || 'Could not undo last bulk change.', 'error');
            return;
        }
        if (typeof fetchProductsFromAPI === 'function') await fetchProductsFromAPI();
        if (typeof renderProducts === 'function') renderProducts();
        if (typeof renderRestaurants === 'function') renderRestaurants();
        window.updateBulkPricePreview();
        await window.refreshBulkUndoStatus();
        showToast(`↺ Restored <strong>${data.restored_count}</strong> products back to original prices!`, 'success');
    } catch (err) {
        showToast('Network error undoing bulk change.', 'error');
    } finally {
        await window.refreshBulkUndoStatus();
    }
};


// ==============================================================================
// 💰 ADMIN 5% COMMISSION & PROFIT TRACKER (DAY / WEEK / MONTH / YEAR)
// ==============================================================================
window._commissionAnalyticsState = {
    granularity: 'month',
    lastData: null,
    chartInstance: null
};

function _fmtInrClean(val) {
    const num = Number(val || 0);
    return `₹${num.toLocaleString('en-IN', { minimumFractionDigits: num % 1 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`;
}

window.setCommissionGranularity = function(gran) {
    const clean = ['day', 'week', 'month', 'year'].includes(gran) ? gran : 'month';
    window._commissionAnalyticsState.granularity = clean;
    ['day', 'week', 'month', 'year'].forEach(g => {
        document.getElementById(`commTab_${g}`)?.classList.toggle('active', g === clean);
    });
    window.loadCommissionProfitAnalytics(false);
};

window.loadCommissionProfitAnalytics = async function(syncInputsFromServer = false) {
    if (typeof window.ensureChartJsLoaded === 'function') {
        try { await window.ensureChartJsLoaded(); } catch (_) {}
    }
    const token = sessionStorage.getItem('dropzyy_auth_token')
        || localStorage.getItem('dropzyy_auth_token')
        || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : '')
        || '';
    if (!token) return null;

    const pctEl = document.getElementById('commProfitPctInput');
    const basisEl = document.getElementById('commCalcBasisSelect');
    const ordEl = document.getElementById('commOrderScopeSelect');
    const storeEl = document.getElementById('commStoreScopeSelect');
    const gran = window._commissionAnalyticsState.granularity || 'month';

    const params = new URLSearchParams({ granularity: gran });
    if (!syncInputsFromServer) {
        const pctVal = parseFloat(pctEl?.value || '5');
        if (!Number.isNaN(pctVal) && pctVal > 0) params.set('profit_percent', String(pctVal));
        if (basisEl?.value) params.set('calc_basis', basisEl.value);
        if (ordEl?.value) params.set('order_scope', ordEl.value);
        if (storeEl?.value) params.set('store_scope', storeEl.value);
    }

    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/analytics/commission-profit?${params.toString()}`, {
            headers: { 'Authorization': `Bearer ${token}`, 'Cache-Control': 'no-cache' }
        }, 12000);
        if (!res || !res.ok) return null;
        const data = await res.json();
        window._commissionAnalyticsState.lastData = data;
        if (syncInputsFromServer && data.config) {
            if (pctEl) pctEl.value = String(data.config.profit_percent ?? 5);
            if (basisEl) basisEl.value = data.config.calc_basis || 'percent_of_total';
            if (ordEl) ordEl.value = data.config.order_scope || 'active';
            if (storeEl) storeEl.value = data.config.store_scope || 'all';
        }
        window.renderCommissionProfitSection(data);
        return data;
    } catch (err) {
        console.warn('[COMMISSION ANALYTICS NOTICE]:', err);
        return null;
    }
};

window.renderCommissionProfitSection = function(data) {
    if (!data) return;
    const cfg = data.config || { profit_percent: 5 };
    const pct = Number(cfg.profit_percent || 5);
    const pill = document.getElementById('commRatePill');
    if (pill) pill.textContent = `${pct}% PROFIT`;

    const kpi = data.kpi || {};
    const bindKpi = (idVal, idSub, slot) => {
        const s = slot || { orders: 0, order_money: 0, profit: 0 };
        const vEl = document.getElementById(idVal);
        const sEl = document.getElementById(idSub);
        if (vEl) vEl.textContent = _fmtInrClean(s.profit);
        if (sEl) sEl.textContent = `On ${_fmtInrClean(s.order_money)} (${s.orders || 0} orders)`;
    };
    bindKpi('commKpiTodayVal', 'commKpiTodaySub', kpi.today);
    bindKpi('commKpiWeekVal', 'commKpiWeekSub', kpi.week);
    bindKpi('commKpiMonthVal', 'commKpiMonthSub', kpi.month);
    bindKpi('commKpiYearVal', 'commKpiYearSub', kpi.year);

    const gran = data.granularity || window._commissionAnalyticsState.granularity || 'month';
    const titleEl = document.getElementById('commChartTitle');
    if (titleEl) {
        const labels = { day: 'Daily Profit Trend (₹)', week: 'Weekly Profit Trend (₹)', month: 'Monthly Profit Trend (₹)', year: 'Yearly Profit Trend (₹)' };
        titleEl.textContent = labels[gran] || 'Profit Trend (₹)';
    }

    const rows = Array.isArray(data.rows) ? data.rows : [];
    const escFn = window._escapeSlotHtml || (v => String(v || '').replace(/[&<>"']/g, ''));
    const tbody = document.getElementById('commissionBreakdownTableBody');
    if (tbody) {
        if (rows.length === 0) {
            tbody.innerHTML = '<tr><td colspan="5" style="padding:18px;text-align:center;color:#64748B;">No matching orders recorded yet for this filter.</td></tr>';
        } else {
            tbody.innerHTML = rows.map(r => `
                <tr style="border-bottom: 1px solid #F1F5F9;">
                    <td style="padding: 8px 10px; font-weight: 800; color: #0F172A;">${escFn(r.label)}</td>
                    <td style="padding: 8px 10px;">${Number(r.orders || 0)}</td>
                    <td style="padding: 8px 10px; font-weight: 700;">${_fmtInrClean(r.order_money)}</td>
                    <td style="padding: 8px 10px; color: #475569;">${_fmtInrClean(r.base_cost)}</td>
                    <td style="padding: 8px 10px;"><span class="comm-profit-pill">+${_fmtInrClean(r.profit)}</span></td>
                </tr>
            `).join('');
        }
    }

    const canvas = document.getElementById('analyticsCommissionChartCanvas');
    if (canvas && typeof Chart !== 'undefined') {
        if (window._commissionAnalyticsState.chartInstance) {
            window._commissionAnalyticsState.chartInstance.destroy();
        }
        const chrono = [...rows].slice(0, 14).reverse();
        window._commissionAnalyticsState.chartInstance = new Chart(canvas, {
            type: 'bar',
            data: {
                labels: chrono.length ? chrono.map(r => r.label) : ['No Data'],
                datasets: [{
                    label: `Dropzyy ${pct}% Profit (₹)`,
                    data: chrono.length ? chrono.map(r => Number(r.profit || 0)) : [0],
                    backgroundColor: '#059669',
                    borderRadius: 6,
                    maxBarThickness: 40
                }]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                    y: { beginAtZero: true }
                }
            }
        });
    }
};

window.saveCommissionProfitSettings = async function() {
    const token = sessionStorage.getItem('dropzyy_auth_token')
        || localStorage.getItem('dropzyy_auth_token')
        || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : '')
        || '';
    const pct = parseFloat(document.getElementById('commProfitPctInput')?.value || '5');
    const basis = document.getElementById('commCalcBasisSelect')?.value || 'percent_of_total';
    const orderScope = document.getElementById('commOrderScopeSelect')?.value || 'active';
    const storeScope = document.getElementById('commStoreScopeSelect')?.value || 'all';
    const btn = document.getElementById('saveCommConfigBtn');
    if (btn) btn.disabled = true;
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/analytics/commission-config`, {
            method: 'PUT',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { 'Authorization': `Bearer ${token}` } : {})
            },
            body: JSON.stringify({
                profit_percent: Number.isNaN(pct) ? 5 : pct,
                calc_basis: basis,
                order_scope: orderScope,
                store_scope: storeScope
            })
        }, 10000);
        if (res && res.ok) {
            showToast(`✅ Saved Dropzyy Profit setting (${pct}%)!`, 'success');
            await window.loadCommissionProfitAnalytics(false);
        } else {
            showToast('Could not save Commission config.', 'error');
        }
    } catch (_) {
        showToast('Network error saving Commission config.', 'error');
    } finally {
        if (btn) btn.disabled = false;
    }
};

window.exportCommissionProfitCSV = function() {
    const data = window._commissionAnalyticsState.lastData;
    const rows = (data && Array.isArray(data.rows)) ? data.rows : [];
    if (rows.length === 0) {
        showToast('No profit records to export for this filter.', 'info');
        return;
    }
    const pct = (data && data.config && data.config.profit_percent) || 5;
    const gran = (data && data.granularity) || 'month';
    const csvLines = [
        `Period (${gran}),Orders,Total Order Money (INR),Vendor/Base Cost (INR),Dropzyy ${pct}% Profit (INR)`
    ];
    rows.forEach(r => {
        const safeLbl = `"${String(r.label || '').replace(/"/g, '""')}"`;
        csvLines.push(`${safeLbl},${r.orders || 0},${Number(r.order_money || 0).toFixed(2)},${Number(r.base_cost || 0).toFixed(2)},${Number(r.profit || 0).toFixed(2)}`);
    });
    const blob = new Blob([csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Dropzyy_${pct}pct_Profit_${gran}.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`📄 Exported ${gran}-wise Commission Profit CSV!`, 'success');
};

// --- Extracted Module: admin_slots ---
// -------------------- Admin 3-Timing-Slot Manager --------------------
window.openAdminGrocerySlotsModal = async function() {
    if (!state.currentUser || !['admin', 'sub_admin'].includes(String(state.currentUser.role || '').toLowerCase())) {
        showToast('Only administrators can configure Grocery delivery timing slots.', 'error');
        return;
    }
    closeModals();
    const modal = document.getElementById('adminGrocerySlotsModal');
    const overlay = document.getElementById('adminGrocerySlotsOverlay');
    if (modal) modal.classList.add('active');
    if (overlay) overlay.classList.add('active');

    const enChk = document.getElementById('adminGrocerySlotsEnabled');
    const nextChk = document.getElementById('adminGrocerySlotsAllowNextDay');
    if (enChk) enChk.checked = state.deliverySettings?.grocery_slots_enabled !== false;
    if (nextChk) nextChk.checked = state.deliverySettings?.grocery_slots_allow_next_day !== false;
    window.syncAdminSlotMasterToggleUI();
    window.renderAdminGrocerySlotsEditor(_buildLocalSlotsFallback(''));

    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/grocery-slots/available?_t=${Date.now()}`, {}, 8000);
        if (res && res.ok) {
            const avail = await res.json();
            if (avail && Array.isArray(avail.slots_config)) {
                state.deliverySettings = {
                    ...(state.deliverySettings || {}),
                    grocery_slots_enabled: avail.enabled !== false,
                    grocery_slots_allow_next_day: avail.allow_next_day !== false,
                    grocery_slots: avail.slots_config
                };
                if (enChk) enChk.checked = avail.enabled !== false;
                if (nextChk) nextChk.checked = avail.allow_next_day !== false;
                window.syncAdminSlotMasterToggleUI();
                window.renderAdminGrocerySlotsEditor(avail);
            }
        }
    } catch (e) {}
};

window.syncAdminSlotMasterToggleUI = function() {
    const enabled = Boolean(document.getElementById('adminGrocerySlotsEnabled')?.checked);
    const list = document.getElementById('adminGrocerySlotsEditorList');
    if (list) {
        list.style.opacity = enabled ? '1' : '0.58';
    }
};

window.updateAdminSlotCutoffHint = function(slotId) {
    const st = document.getElementById(`adminSlotStart_${slotId}`)?.value || '08:00';
    const et = document.getElementById(`adminSlotEnd_${slotId}`)?.value || '11:00';
    const cutInput = document.getElementById(`adminSlotBookBefore_${slotId}`);
    const cutTime = cutInput?.value || _resolveSlotCutoffHhmm(st, '', 30);
    const hintEl = document.getElementById(`adminSlotCutoffHint_${slotId}`);
    if (hintEl) {
        const sMins = _hhmmToTotalMins(st, 480);
        const eMins = _hhmmToTotalMins(et, 660);
        const cMins = _hhmmToTotalMins(cutTime, sMins - 30);
        const diff = sMins - cMins;
        const diffTxt = diff > 0
            ? `${diff} min before slot start`
            : (diff === 0 ? 'exactly at slot start' : `${Math.abs(diff)} min after slot start`);
        if (cMins > eMins) {
            hintEl.innerHTML = `<span style="color:#DC2626;">Book Before (${_formatSlot12h(cutTime)}) cannot be after End Time (${_formatSlot12h(et)}).</span>`;
        } else {
            hintEl.textContent = `Today booking closes at ${_formatSlot12h(cutTime)} (${diffTxt})`;
        }
    }
};

window.renderAdminGrocerySlotsEditor = function(availData) {
    const listEl = document.getElementById('adminGrocerySlotsEditorList');
    const summaryEl = document.getElementById('adminGrocerySlotsLiveSummary');
    if (!listEl) return;

    const cfg = (availData && Array.isArray(availData.slots_config) && availData.slots_config.length)
        ? availData.slots_config
        : _getNormalizedConfiguredSlots();
    const todaySlots = (availData && Array.isArray(availData.days) && availData.days[0]?.slots) || [];
    const todayMap = Object.fromEntries(todaySlots.map(s => [s.id, s]));

    if (summaryEl) {
        const rec = availData?.recommended_slot;
        const nowTxt = availData?.now_ist ? `IST Clock: <strong>${window._escapeSlotHtml(availData.now_ist)}</strong>` : 'IST Schedule Active';
        const recTxt = rec
            ? ` • Next Customer Slot: <strong style="color:#047857;">${window._escapeSlotHtml(rec.full_label)}</strong>`
            : ' • No open slot available right now';
        summaryEl.innerHTML = `<i class="fa-solid fa-clock"></i> ${nowTxt}${recTxt}`;
    }

    listEl.innerHTML = cfg.map((sl, idx) => {
        const tInfo = todayMap[sl.id];
        const bookedToday = tInfo ? Number(tInfo.booked_count || 0) : 0;
        const bookBeforeVal = _resolveSlotCutoffHhmm(sl.start_time, sl.cutoff_time, sl.cutoff_mins);
        const sMins = _hhmmToTotalMins(sl.start_time, 480);
        const cMins = _hhmmToTotalMins(bookBeforeVal, sMins - 30);
        const diff = sMins - cMins;
        const diffTxt = diff > 0
            ? `${diff} min before slot start`
            : (diff === 0 ? 'exactly at slot start' : `${Math.abs(diff)} min after slot start`);
        const todayBadge = !sl.enabled
            ? `<span style="background:#FEE2E2;color:#991B1B;border:1px solid #FCA5A5;padding:2px 8px;border-radius:999px;font-size:0.72rem;font-weight:800;">Paused</span>`
            : (tInfo
                ? `<span style="background:${tInfo.is_selectable ? '#DCFCE7' : '#FEF3C7'};color:${tInfo.is_selectable ? '#065F46' : '#92400E'};border:1px solid ${tInfo.is_selectable ? '#86EFAC' : '#FDE68A'};padding:2px 8px;border-radius:999px;font-size:0.72rem;font-weight:800;">Today: ${bookedToday} booked • ${window._escapeSlotHtml(tInfo.status_note)}</span>`
                : '');
        return `
            <div class="admin-slot-card ${sl.enabled ? '' : 'is-paused'}" id="adminSlotCard_${sl.id}">
                <div class="admin-slot-card-head">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                        <span style="font-weight:800;font-size:0.94rem;color:#0F172A;">${_getSlotIconEmoji(sl.id)} Slot ${idx + 1} (${window._escapeSlotHtml(sl.label)})</span>
                        ${todayBadge}
                    </div>
                    <label style="display:inline-flex;align-items:center;gap:6px;font-size:0.8rem;font-weight:800;color:#047857;cursor:pointer;margin:0;">
                        <input type="checkbox" id="adminSlotEnabled_${sl.id}" ${sl.enabled ? 'checked' : ''} onchange="(function(c){var el=document.getElementById('adminSlotCard_${sl.id}');if(el)el.classList.toggle('is-paused',!c.checked);})(this)" style="accent-color:#059669;width:16px;height:16px;">
                        <span>Active</span>
                    </label>
                </div>
                <div class="admin-slot-fields-grid">
                    <div class="form-group">
                        <label for="adminSlotLabel_${sl.id}">Slot Name</label>
                        <input type="text" id="adminSlotLabel_${sl.id}" value="${window._escapeSlotHtml(sl.label)}" maxlength="32" required>
                    </div>
                    <div class="form-group">
                        <label for="adminSlotStart_${sl.id}">Start Time</label>
                        <input type="time" id="adminSlotStart_${sl.id}" value="${window._escapeSlotHtml(sl.start_time)}" oninput="window.updateAdminSlotCutoffHint('${sl.id}')" required>
                    </div>
                    <div class="form-group">
                        <label for="adminSlotEnd_${sl.id}">End Time</label>
                        <input type="time" id="adminSlotEnd_${sl.id}" value="${window._escapeSlotHtml(sl.end_time)}" oninput="window.updateAdminSlotCutoffHint('${sl.id}')" required>
                    </div>
                    <div class="form-group">
                        <label for="adminSlotBookBefore_${sl.id}">Book Before (Expiry)</label>
                        <input type="time" id="adminSlotBookBefore_${sl.id}" value="${window._escapeSlotHtml(bookBeforeVal)}" oninput="window.updateAdminSlotCutoffHint('${sl.id}')" required>
                    </div>
                    <div class="form-group">
                        <label for="adminSlotMax_${sl.id}">Max Orders/Day</label>
                        <input type="number" id="adminSlotMax_${sl.id}" value="${Number(sl.max_orders ?? 0)}" min="0" max="10000" step="1" title="0 = Unlimited">
                    </div>
                </div>
                <div class="admin-slot-cutoff-hint" id="adminSlotCutoffHint_${sl.id}">
                    Today booking closes at ${_formatSlot12h(bookBeforeVal)} (${diffTxt})
                </div>
            </div>
        `;
    }).join('');
};

window.resetAdminGrocerySlotsDefaults = function() {
    const enChk = document.getElementById('adminGrocerySlotsEnabled');
    const nextChk = document.getElementById('adminGrocerySlotsAllowNextDay');
    if (enChk) enChk.checked = true;
    if (nextChk) nextChk.checked = true;
    window.syncAdminSlotMasterToggleUI();
    window.renderAdminGrocerySlotsEditor({
        enabled: true,
        allow_next_day: true,
        slots_config: DEFAULT_GROCERY_SLOTS_UI
    });
    showToast('Reset form to 8-11 AM / 1-4 PM / 5-8 PM defaults. Click Save to apply.', 'info');
};

window.saveAdminGrocerySlotsConfig = async function(event) {
    if (event) event.preventDefault();
    const enabled = Boolean(document.getElementById('adminGrocerySlotsEnabled')?.checked);
    const allowNextDay = Boolean(document.getElementById('adminGrocerySlotsAllowNextDay')?.checked);
    const statusEl = document.getElementById('adminGrocerySlotsSaveStatus');
    const saveBtn = document.getElementById('adminGrocerySlotsSaveBtn');

    const slotsPayload = ['morning', 'afternoon', 'evening'].map(sid => {
        const st = document.getElementById(`adminSlotStart_${sid}`)?.value || '08:00';
        const et = document.getElementById(`adminSlotEnd_${sid}`)?.value || '11:00';
        const bt = document.getElementById(`adminSlotBookBefore_${sid}`)?.value || _resolveSlotCutoffHhmm(st, '', 30);
        const sMins = _hhmmToTotalMins(st, 480);
        const cMins = _hhmmToTotalMins(bt, sMins - 30);
        return {
            id: sid,
            label: (document.getElementById(`adminSlotLabel_${sid}`)?.value || sid).trim(),
            start_time: st,
            end_time: et,
            cutoff_time: bt,
            cutoff_mins: Math.max(0, Math.min(360, sMins - cMins)),
            max_orders: parseInt(document.getElementById(`adminSlotMax_${sid}`)?.value || '0', 10) || 0,
            enabled: Boolean(document.getElementById(`adminSlotEnabled_${sid}`)?.checked)
        };
    });

    for (const sl of slotsPayload) {
        if (!sl.label) {
            showToast('Please enter a name for all 3 slots.', 'warning');
            return;
        }
        if (sl.end_time <= sl.start_time) {
            showToast(`Slot '${sl.label}': End time must be after Start time.`, 'warning');
            return;
        }
        if (sl.cutoff_time > sl.end_time) {
            showToast(`Slot '${sl.label}': Book Before time (${_formatSlot12h(sl.cutoff_time)}) cannot be after End time (${_formatSlot12h(sl.end_time)}).`, 'warning');
            return;
        }
    }
    if (enabled && !slotsPayload.some(s => s.enabled)) {
        showToast('Keep at least 1 slot active while 3-Slot Grocery Delivery is enabled.', 'warning');
        return;
    }

    if (saveBtn) saveBtn.disabled = true;
    try {
        const token = localStorage.getItem('dropzyy_auth_token') || (state.currentUser ? (state.currentUser.access_token || state.currentUser.token) : null);
        const headers = { 'Content-Type': 'application/json' };
        if (token) headers['Authorization'] = `Bearer ${token}`;

        const res = await fetchWithTimeout(`${API_BASE_URL}/admin/grocery-slots`, {
            method: 'PUT',
            headers,
            body: JSON.stringify({
                grocery_slots_enabled: enabled,
                grocery_slots_allow_next_day: allowNextDay,
                grocery_slots: slotsPayload
            })
        }, 15000);

        const data = await (res ? res.json().catch(() => ({})) : {});
        if (!res || !res.ok) {
            showToast(data.detail || 'Could not save Grocery timing slots.', 'error');
            return;
        }

        state.deliverySettings = {
            ...(state.deliverySettings || {}),
            grocery_slots_enabled: data.grocery_slots_enabled !== false,
            grocery_slots_allow_next_day: data.grocery_slots_allow_next_day !== false,
            grocery_slots: Array.isArray(data.grocery_slots) ? data.grocery_slots : slotsPayload
        };
        try {
            localStorage.setItem('dropzyy_delivery_settings', JSON.stringify(state.deliverySettings));
        } catch (_) {}

        window.renderHomeGrocerySlotsHint();
        window.syncDeliveryModalSlotSummary();
        window.syncLocationSlotCheckboxLabels();
        if (typeof renderAdminLocationsList === 'function') renderAdminLocationsList();

        if (statusEl) {
            statusEl.innerHTML = `<span style="color:#059669;"><i class="fa-solid fa-circle-check"></i> Saved!</span>`;
        }
        showToast('🕒 <strong>3-Timing-Slot Grocery schedule saved!</strong>', 'success');

        const availRes = await fetchWithTimeout(`${API_BASE_URL}/grocery-slots/available?_t=${Date.now()}`, {}, 8000).catch(() => null);
        if (availRes && availRes.ok) {
            window.renderAdminGrocerySlotsEditor(await availRes.json());
        }
    } catch (err) {
        showToast('Network error saving Grocery timing slots.', 'error');
    } finally {
        if (saveBtn) saveBtn.disabled = false;
    }
};

window.renderMandiSlotsOverviewCard = async function(isMandiMgr) {
    const card = document.getElementById('mandiSlotsOverviewCard');
    if (!card) return;
    if (!isMandiMgr || state.deliverySettings?.grocery_slots_enabled === false) {
        card.classList.add('hidden');
        card.innerHTML = '';
        return;
    }
    card.classList.remove('hidden');
    const paint = (avail) => {
        const todaySlots = (avail && Array.isArray(avail.days) && avail.days[0]?.slots) || [];
        const chips = todaySlots.map(s => {
            const bg = s.is_selectable ? '#FFFFFF' : '#F8FAFC';
            const bd = s.is_selectable ? '#6EE7B7' : '#CBD5E1';
            return `
                <div style="flex:1;min-width:170px;background:${bg};border:1.5px solid ${bd};border-radius:10px;padding:8px 10px;">
                    <div style="font-weight:800;font-size:0.84rem;color:#0F172A;">${_getSlotIconEmoji(s.id)} ${window._escapeSlotHtml(s.label)}</div>
                    <div style="font-size:0.75rem;font-weight:700;color:#047857;">${window._escapeSlotHtml(s.display_window)}</div>
                    <div style="font-size:0.72rem;color:#475569;margin-top:2px;">Today: <strong>${Number(s.booked_count || 0)}</strong> booked • ${window._escapeSlotHtml(s.status_note)}</div>
                </div>
            `;
        }).join('');
        card.innerHTML = `
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
                <span style="font-weight:800;font-size:0.9rem;color:#065F46;"><i class="fa-solid fa-clock"></i> Today's 3 Dispatch Shifts (Admin Configured)</span>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <button type="button" class="btn btn-sm" onclick="openBookingTrackingModal('pending_items')" style="background:#059669;color:#FFFFFF;border:none;font-size:0.76rem;font-weight:800;padding:6px 12px;border-radius:8px;cursor:pointer;"><i class="fa-solid fa-boxes-stacked"></i> Pending Items List</button>
                    <button type="button" class="btn btn-secondary btn-sm" onclick="openBookingTrackingModal('pending_orders')" style="font-size:0.76rem;font-weight:700;">Filter Orders by Slot <i class="fa-solid fa-arrow-right"></i></button>
                </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">${chips || '<span style="font-size:0.8rem;color:#64748B;">No slots active today.</span>'}</div>
        `;
    };
    paint(_buildLocalSlotsFallback(''));
    try {
        const res = await fetchWithTimeout(`${API_BASE_URL}/grocery-slots/available?_t=${Date.now()}`, {}, 8000);
        if (res && res.ok) paint(await res.json());
    } catch (e) {}
};

window._adminToolsBundleLoaded = true;
})();
