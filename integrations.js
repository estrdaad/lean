(() => {
  'use strict';
  const endpoint = 'https://goog-voice-bridge.estrdaad-reader.workers.dev/status';
  const snapshotKey = 'reader-integrations-status-v1';
  const $ = id => document.getElementById(id);
  const fmt = n => Number(n).toLocaleString('ar-SA');
  const date = n => new Intl.DateTimeFormat('ar-SA', {dateStyle:'medium',timeStyle:'short',timeZone:'Asia/Riyadh'}).format(new Date(n));
  let previous = null;
  let staleTimer;
  try { previous = JSON.parse(localStorage.getItem(snapshotKey)); } catch { /* Read-only page works without storage. */ }
  function valid(data) {
    const fields = ['chirpMonthlyChars','chirpMonthlyCap','wavenetMonthlyChars','wavenetMonthlyCap','geminiDailyRequests','geminiTtsDailyRequests'];
    return data?.status === 'ok' && fields.every(key => Number.isFinite(data.usage?.[key]) && data.usage[key] >= 0) && data.usage.chirpMonthlyCap > 0 && data.usage.wavenetMonthlyCap > 0;
  }
  function renderFreeAccounts(free, stale) {
    const list = $('gemini-account-list');
    const projects = free?.projects || [];
    $('gemini-account-list-status').textContent = free?.configurationError ? 'تعذر قراءة حسابات Gemini من إعدادات الخادم.' : !projects.length ? 'لم يصل أي حساب Gemini مجاني مرتبط بعد.' : `${stale ? 'آخر حسابات معروفة؛ البيانات قديمة: ' : 'الحسابات المرتبطة حاليًا: '}${fmt(projects.length)} مشروع.`;
    list.replaceChildren();
    for (const project of projects) {
      const card = document.createElement('article'); card.className = 'card';
      card.dataset.projectId = project.projectId;
      card.dataset.active = String(free.activeProjectId === project.projectId);
      const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = 'Gemini TTS · مشروع مجاني مضاف';
      const title = document.createElement('h3'); title.className = 'account-name';
      title.textContent = project.accountNames?.length ? project.accountNames.join(' / ') : 'حساب Gemini غير مسمى';
      const details = document.createElement('dl');
      const row = (label, value, ltr = false) => {
        const dt = document.createElement('dt'); dt.textContent = label;
        const dd = document.createElement('dd'); dd.textContent = value;
        if (ltr) dd.dir = 'ltr'; details.append(dt, dd);
      };
      row('المشروع', project.projectId, true);
      row('المفاتيح', fmt(project.keyCount || 1));
      row('حد اليوم المسجّل', project.dailyRequestLimit == null ? 'غير مضبوط؛ راجع AI Studio' : `${fmt(project.dailyRequestLimit)} طلبًا`);
      row('حد الدقيقة المسجّل', project.requestsPerMinute == null ? 'غير مضبوط؛ راجع AI Studio' : `${fmt(project.requestsPerMinute)} طلبات`);
      row('محاولات اليوم', project.usage ? fmt(project.usage.requests) : 'غير معروفة');
      row('الاستخدام', !free.activeProjectId ? 'لم يُحدّد الحساب الحالي' : free.activeProjectId === project.projectId ? 'الحساب الحالي' : 'حساب احتياطي');
      row('حالة العداد', stale ? 'بيانات قديمة؛ حدّث الصفحة' : !project.usage ? 'تعذر التحقق' : 'متاح');
      card.append(tag, title, details); list.append(card);
    }
  }
  function render(data, observedAt, stale) {
    for (const [name, usedKey, capKey] of [['chirp','chirpMonthlyChars','chirpMonthlyCap'],['wave','wavenetMonthlyChars','wavenetMonthlyCap']]) {
      const used = data.usage[usedKey], cap = data.usage[capKey];
      $(name+'-remaining').textContent = `${fmt(Math.max(0,cap-used))} حرف متبقٍ`;
      $(name+'-detail').textContent = `${fmt(used)} حرفًا محجوزًا من ${fmt(cap)} حرف في سقف الوسيط.`;
      $(name+'-progress').hidden = false;
      $(name+'-progress').value = Math.min(100,100*used/cap);
    }
    $('freshness').dataset.state = stale ? 'stale' : 'fresh';
    $('freshness').textContent = `${stale ? 'بيانات قديمة؛ آخر رصد محفوظ' : 'آخر رصد من الوسيط'}: ${date(observedAt)} بتوقيت الرياض. نطاق الرصد: طلبات الوسيط فقط.`;
    $('protection').textContent = stale ? 'حالة الحماية غير مؤكدة الآن؛ الأرقام أعلاه قديمة.' : data.quotaProtectionReady ? 'الحجز المشترك فعّال؛ يتوقف التوليد عند السقف أو تعطل حماية الحصص.' : 'حماية الحجز غير متاحة؛ يجب أن يبقى التوليد الجديد متوقفًا.';
    const shifted = new Date(Date.now()-8*3600000);
    const reset = Date.UTC(shifted.getUTCFullYear(),shifted.getUTCMonth()+1,1,8);
    $('reset').textContent = `التجدد الشهري التالي: ${date(reset)} بتوقيت الرياض، وفق دورة تسعير قوقل (UTC−8).`;
    $('secrets').textContent = `الربط${stale ? ' عند آخر رصد' : ''}: Google TTS ${data.secretsConfigured?.googleTts ? 'مفعّل' : 'غير مفعّل'} · Gemini ${data.secretsConfigured?.gemini ? 'مفعّل' : 'غير مفعّل'}. لا تُجلب قيم المفاتيح إلى هذه الصفحة.`;
    const accounts = data.ttsAccounts;
    $('tts-accounts-status').textContent = accounts?.configurationError ? 'تعذر قراءة إعداد المفاتيح؛ التوليد الجديد متوقف حتى تصحيحه.' : accounts ? `${stale ? 'عند آخر رصد: ' : ''}${fmt(accounts.keyCount)} مفتاح، و${fmt(accounts.projectCount)} مشروع، و${fmt(accounts.groups.length)} مجموعة حصة. الانتقال تلقائي عند نفاد الحصة أو تعطل المفتاح.` : 'لم تصل تفاصيل المفاتيح من الوسيط بعد.';
    $('tts-accounts-balances').textContent = accounts?.groups.map(group => `${group.id}: ${group.quotaProtectionReady ? `Chirp ${fmt(Math.max(0, group.chirpMonthlyCap-group.chirpMonthlyChars))} حرف متبقٍ، وWaveNet ${fmt(Math.max(0, group.wavenetMonthlyCap-group.wavenetMonthlyChars))} حرف متبقٍ` : 'تعذر التحقق من الحصة'}`).join(' · ') || '';
    const free = data.geminiTtsAccounts;
    renderFreeAccounts(free, stale);
    $('gemini-free-status').textContent = free?.configurationError ? 'تعذر قراءة إعداد مفاتيح Gemini المجانية؛ التوليد الجديد متوقف.' : free?.configured ? `${stale ? 'عند آخر رصد: ' : ''}${fmt(free.keyCount)} مفتاح في ${fmt(free.projectCount)} مشروع مستقل. ${free.trackingReady ? 'عدادات المحاولات متاحة؛ التبديل بعد رفض Google فقط.' : 'تعذر التحقق من بعض العدادات.'}` : 'لم تُضف مفاتيح Gemini مجانية إلى الخادم بعد.';
    $('gemini-free-balances').textContent = free?.projects?.map(project => `${project.accountNames?.join(' / ') || project.projectId}: ${project.usage ? `${fmt(project.usage.requests)} محاولة اليوم${project.dailyRequestLimit == null ? '؛ حصة Google المتبقية غير معروفة' : `، والحد المسجّل ${fmt(project.dailyRequestLimit)}`}${project.usage.cooldownUntil > Date.now() ? `؛ موعد اقترحه آخر رفض من Google: ${date(project.usage.cooldownUntil)}` : ''}` : 'العداد غير متاح'}`).join(' · ') || '';
    $('gemini-usage').textContent = `عبر الوسيط اليوم: ${fmt(data.usage.geminiDailyRequests)} طلب مناقشة، و${fmt(data.usage.geminiTtsDailyRequests)} طلب صوت بالمفتاح السابق، و${data.usage.geminiFreeTtsDailyRequests == null ? "عدد غير معروف من" : fmt(data.usage.geminiFreeTtsDailyRequests)} محاولة صوت بالمشاريع المجانية. هذه أعداد طلبات ومحاولات، وليست تكاليف أو إجمالي استخدام AI Studio.`;
    $('storage-status').textContent = `${stale ? 'عند آخر رصد: ' : ''}عدادات KV ${data.kvPersistent ? 'دائمة' : 'غير مؤكدة'}؛ ذاكرة الصوت ${data.audioCachePersistent ? 'دائمة' : 'غير مؤكدة'}. الحجم وعدد عمليات التخزين غير مقاسين هنا.`;
  }
  async function refresh() {
    $('refresh').disabled = true;
    const controller = new AbortController();
    const timer = setTimeout(()=>controller.abort(),12000);
    try {
      const response = await fetch(endpoint,{cache:'no-store',signal:controller.signal});
      if (!response.ok) throw new Error('Unavailable');
      const data = await response.json();
      if (!valid(data)) throw new Error('Incomplete status');
      previous = {data,observedAt:Date.now()};
      try { localStorage.setItem(snapshotKey,JSON.stringify(previous)); } catch { /* Fresh state is still usable. */ }
      render(data,previous.observedAt,false);
      clearTimeout(staleTimer);
      staleTimer = setTimeout(() => render(previous.data,previous.observedAt,true),120000);
    } catch {
      if (valid(previous?.data) && Number.isFinite(previous.observedAt)) render(previous.data,previous.observedAt,true);
      else { $('freshness').dataset.state='error'; $('freshness').textContent='تعذر جلب الاستخدام. لا تتوفر أرقام مؤكدة الآن؛ القيم غير المعروفة لا تعني صفرًا.'; $('protection').textContent='حالة حماية الحصص غير متحققة الآن.'; $('gemini-account-list-status').textContent='تعذر جلب أسماء الحسابات المرتبطة الآن.'; }
    } finally { clearTimeout(timer); $('refresh').disabled=false; }
  }
  $('refresh').addEventListener('click',refresh);
  try { $('local-storage').textContent = typeof indexedDB === 'undefined' ? 'التخزين المحلي غير متاح في هذا المتصفح.' : 'المتصفح يدعم التخزين المحلي؛ لم تُفحص إمكانية الكتابة أو الحجم بعد.'; } catch { $('local-storage').textContent='تعذر التحقق من التخزين المحلي.'; }
  if (valid(previous?.data) && Number.isFinite(previous.observedAt)) render(previous.data,previous.observedAt,true);
  if (navigator.storage?.estimate) navigator.storage.estimate().then(info => {
    if (!Number.isFinite(info.usage)) return;
    $('local-storage').textContent = `المساحة المستخدمة لهذا الموقع على الجهاز: نحو ${fmt(Math.round(info.usage/1048576*10)/10)} ميغابايت. يشمل التقدير الكتب والصوت وبيانات الموقع الأخرى؛ ليس حجم الحفظ السحابي.`;
  }).catch(()=>{});
  refresh();
})();
