// V29.14.1 - Feedback-Hotfix: sichtbarer Speicherstatus + robuste Edge-Function-Fehlerausgabe.
(() => {
  'use strict';
  const config = window.BASAR_CONFIG;
  if (!config?.supabaseUrl || !config?.supabasePublishableKey || !window.supabase?.createClient) {
    console.error('Basar-Konfiguration oder Supabase-Bibliothek fehlt.'); return;
  }
  const supabase = window.supabase.createClient(config.supabaseUrl, config.supabasePublishableKey);
  const $ = id => document.getElementById(id);
  const euro = value => Number(value).toLocaleString('de-DE', { style: 'currency', currency: 'EUR' });
  const specialDiscountAmount = row => {
    const price = Math.max(0, Number(row?.preis || 0));
    const discount = Math.max(0, Number(row?.sonderrabatt_betrag || 0));
    return Math.min(price, discount);
  };
  const payableAmount = row => Math.max(0, Number(row?.preis || 0) - specialDiscountAmount(row));
  const isFreeBooking = row => !!row && !['storniert','abgelaufen'].includes(row.zahlungsstatus) && payableAmount(row) < 0.005;
  let currentUser = null, basare = [], bookings = [], allBookings = [], waitlist = [], selectedBasarId = null, selectedBooking = null;
  let profileExists = false, onboardingMode = false, profileSnapshot = null;
  let isPlatformAdmin = false, platformAccounts = [];
  let basarFormDirty = false;
  let feedbackState = null;
  const FEEDBACK_STANDARD_QUESTIONS = [
    { id:'gesamt', type:'rating', label:'Wie zufrieden warst du insgesamt?' },
    { id:'organisation', type:'rating', label:'Wie zufrieden warst du mit Organisation und Ablauf?' },
    { id:'buchung', type:'rating', label:'Wie fandest du Anmeldung und Buchung?' },
    { id:'tischaufteilung', type:'rating', label:'Wie fandest du Tischaufteilung und Platzangebot?' },
    { id:'kommunikation', type:'rating', label:'Wie fandest du die Kommunikation vor dem Basar?' },
    { id:'gefallen', type:'text', label:'Was hat dir besonders gut gefallen?' },
    { id:'verbessern', type:'text', label:'Was sollten wir beim nächsten Mal verbessern?' },
    { id:'wieder', type:'choice', label:'Würdest du wieder teilnehmen?', options:['Ja','Vielleicht','Nein'] }
  ];

  function isBasarEditorOpen() {
    const card = $('basarFormCard');
    return !!card && !card.classList.contains('hidden');
  }
  function resetBasarFormDirty() { basarFormDirty = false; }
  function markBasarFormDirty() { if (isBasarEditorOpen()) basarFormDirty = true; }
  function confirmDiscardBasarChanges() {
    if (!basarFormDirty) return true;
    return window.confirm('Du hast noch ungespeicherte Änderungen am Basar. Möchtest du sie wirklich verwerfen?');
  }

  function formatDate(value) { if (!value) return ''; return new Intl.DateTimeFormat('de-DE', { day: '2-digit', month: 'long', year: 'numeric' }).format(new Date(`${value}T12:00:00`)); }
  function formatDateTime(value) { if (!value) return ''; return new Intl.DateTimeFormat('de-DE', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)); }
  function deadlineInfo(row) {
    if (!row || row.zahlungsstatus !== 'offen' || isFreeBooking(row)) return { state: 'normal', text: '', days: null };
    const exact = !!(row.ist_nachruecker && row.nachruecker_zahlungsfrist_at);
    const deadline = exact ? new Date(row.nachruecker_zahlungsfrist_at) : (row.zahlungsfrist ? new Date(`${row.zahlungsfrist}T00:00:00`) : null);
    if (!deadline || Number.isNaN(deadline.getTime())) return { state: 'normal', text: '', days: null };
    if (exact) {
      const ms = deadline.getTime() - Date.now();
      if (ms < 0) return { state: 'overdue', text: 'Nachrückfrist abgelaufen', days: -1 };
      const hours = Math.max(0, Math.ceil(ms / 3600000));
      if (hours <= 24) return { state: 'today', text: `Noch ca. ${hours} Std.`, days: 0 };
      return { state: 'open', text: `Noch ca. ${hours} Std.`, days: Math.ceil(hours/24) };
    }
    const today = new Date(); today.setHours(0,0,0,0);
    const days = Math.round((deadline.getTime() - today.getTime()) / 86400000);
    if (days < 0) return { state: 'overdue', text: `${Math.abs(days)} ${Math.abs(days) === 1 ? 'Tag' : 'Tage'} überfällig`, days };
    if (days === 0) return { state: 'today', text: 'Heute fällig', days };
    return { state: 'open', text: days === 1 ? 'Noch 1 Tag' : `Noch ${days} Tage`, days };
  }
  function paymentDeadlineDisplay(row) {
    if (!row || isFreeBooking(row)) return 'Entfällt';
    if (row.ist_nachruecker && row.nachruecker_zahlungsfrist_at) return formatDateTime(row.nachruecker_zahlungsfrist_at);
    return formatDate(row.zahlungsfrist);
  }
  function bookingStatusInfo(row) {
    if (row?.zahlungsstatus === 'storniert') return ['Storniert','storniert'];
    if (row?.zahlungsstatus === 'abgelaufen') return ['Frist abgelaufen','abgelaufen'];
    if (isFreeBooking(row)) return ['Kostenfrei','bezahlt'];
    if (row?.zahlungsstatus === 'bezahlt') return ['Bezahlt','bezahlt'];
    const deadline = deadlineInfo(row);
    if (deadline.state === 'overdue') return ['Überfällig','ueberfaellig'];
    if (deadline.state === 'today') return ['Heute fällig','heute'];
    return ['Offen','offen'];
  }
  function escapeHtml(value) { return String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&#039;'); }
  function showError(id, message) { const box=$(id); box.textContent=message; box.classList.remove('hidden'); }
  function clearError(id) { const box=$(id); box.textContent=''; box.classList.add('hidden'); }
  function humanizeError(error) { const m=error?.message || String(error || 'Unbekannter Fehler.'); if (/permission|row-level security|not authorized/i.test(m)) return 'Keine Berechtigung für diese Aktion.'; if (/nicht genuegend/i.test(m)) return 'Nicht genügend freie Tische vorhanden.'; return m; }
  function hasValidCoordinates(value) {
    const latRaw = value?.latitude;
    const lonRaw = value?.longitude;
    if (latRaw === null || latRaw === undefined || latRaw === '' || lonRaw === null || lonRaw === undefined || lonRaw === '') return false;
    const lat = Number(latRaw), lon = Number(lonRaw);
    return Number.isFinite(lat) && Number.isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
  }

  function approvalStatus() { return profileSnapshot?.freigabestatus || (profileExists ? 'ausstehend' : null); }
  function isApprovedOrganizer() { return approvalStatus() === 'freigegeben'; }

  function renderAccountStatus() {
    const box = $('accountStatusBanner');
    if (!box || !profileExists) { if (box) box.classList.add('hidden'); return; }
    const status = approvalStatus();
    box.classList.remove('hidden','approved','pending','blocked');
    const chip = $('accountStatusChip'), icon = $('accountStatusIcon'), title = $('accountStatusTitle'), text = $('accountStatusText');
    if (status === 'freigegeben') {
      box.classList.add('approved'); chip.textContent = 'Freigegeben'; icon.textContent = '✓'; title.textContent = 'Veranstalterkonto freigegeben';
      text.textContent = 'Du kannst deine aktiven Basare selbst öffentlich auf der Basar Tischbörse anzeigen oder als Entwurf speichern.';
    } else if (status === 'gesperrt') {
      box.classList.add('blocked'); chip.textContent = 'Gesperrt'; icon.textContent = '!'; title.textContent = 'Veranstalterkonto gesperrt';
      text.textContent = profileSnapshot?.sperrgrund ? `Grund: ${profileSnapshot.sperrgrund}` : 'Deine Basare sind derzeit nicht öffentlich sichtbar. Bitte wende dich an den Plattformbetreiber.';
    } else {
      box.classList.add('pending'); chip.textContent = 'Prüfung ausstehend'; icon.textContent = '…'; title.textContent = 'Freigabe wird geprüft';
      text.textContent = 'Du kannst dein Profil und deine Basare bereits vorbereiten. Öffentlich sichtbar werden Basare erst nach Freigabe deines Veranstalterkontos.';
    }
    updatePublicationControls();
  }

  function updatePublicationControls() {
    const checkbox = $('basarPublished'), hint = $('basarPublicationHint');
    if (!checkbox || !hint) return;
    const status = approvalStatus();
    const approved = status === 'freigegeben';
    checkbox.disabled = !approved;
    if (approved) hint.textContent = 'Wenn aktiviert und der Buchungsstatus auf „Aktiv“ steht, erscheint der Basar öffentlich in Suche und Umkreissuche.';
    else if (status === 'gesperrt') hint.textContent = 'Veröffentlichung ist gesperrt. Deine bestehenden Daten bleiben erhalten, sind aber nicht öffentlich sichtbar.';
    else hint.textContent = 'Die Veröffentlichung wird nach Freigabe deines Veranstalterkontos freigeschaltet.';
  }

  async function geocodeBasarLocation(plz, stadt) {
    const query = [plz, stadt, 'Deutschland'].filter(Boolean).join(' ');
    if (!query.trim() || (!plz && !stadt)) return null;
    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('countrycodes', 'de');
    url.searchParams.set('limit', '1');
    url.searchParams.set('q', query);
    const response = await fetch(url, { headers: { 'Accept-Language': 'de' } });
    if (!response.ok) return null;
    const results = await response.json();
    const hit = Array.isArray(results) ? results[0] : null;
    const latitude = Number(hit?.lat), longitude = Number(hit?.lon);
    return Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
  }

  function setAuthMode(mode) {
    const login = mode === 'login';
    $('loginPanel').classList.toggle('hidden', !login);
    $('registerPanel').classList.toggle('hidden', login);
    $('showLoginButton').classList.toggle('active', login);
    $('showRegisterButton').classList.toggle('active', !login);
    clearError('loginError'); clearError('registerError');
  }

  function applyDashboardMode() {
    const locked = !profileExists;
    onboardingMode = locked;
    $('onboardingBanner').classList.toggle('hidden', !locked);
    $('basarListCard').classList.toggle('hidden', locked);
    $('basarFormCard').classList.add('hidden');
    $('selectedBasarCard').classList.toggle('hidden', locked || !selectedBasarId);
    $('bookingCard').classList.toggle('hidden', locked || !selectedBasarId);
    if (locked) {
      $('onboardingTitle').textContent = 'Willkommen bei der Basar Tischbörse';
      $('onboardingText').textContent = 'Schritt 1 von 2: Vervollständige zuerst deine Veranstalterdaten. Danach legst du deinen ersten Basar an.';
      $('saveProfileButton').textContent = 'Veranstalterdaten speichern und weiter';
      setTimeout(() => $('profileName').focus(), 0);
    } else {
      $('saveProfileButton').textContent = 'Veranstalterdaten speichern';
    }
  }

  async function loadProfile() {
    clearError('profileError');
    const { data, error } = await supabase.from('veranstalter').select('*').eq('user_id', currentUser.id).maybeSingle();
    if (error) throw error;
    if (!data) {
      $('profileForm').reset();
      $('profileEmail').value = currentUser.email || '';
      $('profileTransferActive').checked = false;
      $('profilePaypalLinkActive').checked = false;
      profileSnapshot = null;
      return false;
    }
    $('profileName').value = data.name || '';
    $('profileStreet').value = data.strasse || '';
    $('profileHouseNumber').value = data.hausnummer || '';
    $('profileZip').value = data.plz || '';
    $('profileCity').value = data.ort || '';
    $('profilePhone').value = data.telefon || '';
    $('profileEmail').value = data.email || currentUser.email || '';
    $('profileAccountHolder').value = data.kontoinhaber || '';
    $('profileIban').value = data.iban || '';
    $('profileTransferActive').checked = data.ueberweisung_aktiv === true;
    $('profilePaypalLinkActive').checked = data.paypal_link_aktiv === true;
    $('profilePaypalLink').value = data.paypal_link || '';
    profileSnapshot = data;
    return true;
  }

  async function saveProfile(event) {
    event.preventDefault(); clearError('profileError');
    const payload = {
      user_id: currentUser.id,
      name: $('profileName').value.trim(), strasse: $('profileStreet').value.trim(), hausnummer: $('profileHouseNumber').value.trim(),
      plz: $('profileZip').value.trim(), ort: $('profileCity').value.trim(), telefon: $('profilePhone').value.trim() || null,
      email: $('profileEmail').value.trim(), kontoinhaber: $('profileAccountHolder').value.trim() || null,
      iban: $('profileIban').value.trim() || null,
      ueberweisung_aktiv: $('profileTransferActive').checked,
      paypal_link_aktiv: $('profilePaypalLinkActive').checked,
      paypal_link: $('profilePaypalLink').value.trim() || null,
      updated_at: new Date().toISOString()
    };
    if (!payload.name || !payload.strasse || !payload.hausnummer || !payload.plz || !payload.ort || !payload.email) {
      return showError('profileError', 'Bitte alle Pflichtfelder der Veranstalterdaten ausfüllen.');
    }
    if (payload.ueberweisung_aktiv && !payload.iban) return showError('profileError', 'Für Überweisung bitte eine IBAN hinterlegen.');
    if (payload.paypal_link_aktiv && !/^https:\/\/(?:www\.)?(?:paypal\.me|paypal\.com)\//i.test(payload.paypal_link || '')) return showError('profileError', 'Bitte einen gültigen HTTPS-PayPal-Link (paypal.me oder paypal.com) hinterlegen.');
    if (!payload.ueberweisung_aktiv && !payload.paypal_link_aktiv) return showError('profileError', 'Bitte mindestens eine Zahlungsart aktivieren.');
    const wasOnboarding = onboardingMode;
    const button=$('saveProfileButton'); button.disabled=true; button.textContent='Speichert …';
    try {
      const { error } = await supabase.from('veranstalter').upsert(payload, { onConflict: 'user_id' });
      if (error) throw error;
      profileExists = true; onboardingMode = false;
      await loadProfile();
      button.textContent='Gespeichert ✓';
      applyDashboardMode();
      renderAccountStatus();
      if (wasOnboarding) {
        await loadBasare();
        $('onboardingBanner').classList.remove('hidden');
        $('onboardingTitle').textContent = 'Schritt 2 von 2: Ersten Basar anlegen';
        $('onboardingText').textContent = 'Deine Veranstalterdaten sind gespeichert. Lege jetzt deinen ersten Basar mit Preisen und Buchungsregeln an.';
        startNewBasar();
      } else {
        renderDashboardOverview();
      }
      setTimeout(() => { button.textContent='Veranstalterdaten speichern'; }, 1500);
    } catch (error) { console.error(error); showError('profileError', humanizeError(error)); button.textContent='Veranstalterdaten speichern'; }
    finally { button.disabled=false; }
  }

  function bookingBlocksTable(r) { return ['offen','bezahlt'].includes(r.zahlungsstatus); }

  function getBasarBookingStats(basarId) {
    const rows = allBookings.filter(r => Number(r.basar_id) === Number(basarId));
    const blocking = rows.filter(bookingBlocksTable);
    return {
      rows,
      reserved: blocking.reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0),
      childrenReserved: blocking.filter(r=>r.verkaufsbereich==='kinder').reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0),
      adultsReserved: blocking.filter(r=>r.verkaufsbereich==='erwachsene').reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0),
      open: rows.filter(r=>r.zahlungsstatus==='offen' && !isFreeBooking(r)).length,
      paid: rows.filter(r=>r.zahlungsstatus==='bezahlt' && !isFreeBooking(r)).length,
      free: rows.filter(isFreeBooking).length,
      paidAmount: rows.filter(r=>r.zahlungsstatus==='bezahlt' && !isFreeBooking(r)).reduce((sum,r)=>sum+payableAmount(r),0),
      discountAmount: rows.filter(r=>!['storniert','abgelaufen'].includes(r.zahlungsstatus)).reduce((sum,r)=>sum+specialDiscountAmount(r),0)
    };
  }

  function renderDashboardOverview() {
    const box = $('dashboardOverview');
    if (!profileExists) { box.classList.add('hidden'); return; }
    box.classList.remove('hidden');
    const activeBasars = basare.filter(b=>b.aktiv);
    const publicBasars = basare.filter(b=>b.aktiv && b.veroeffentlicht && isApprovedOrganizer());
    const openRows = allBookings.filter(r=>r.zahlungsstatus==='offen' && !isFreeBooking(r));
    const paidRows = allBookings.filter(r=>r.zahlungsstatus==='bezahlt' && !isFreeBooking(r));
    const discountTotal = allBookings.filter(r=>!['storniert','abgelaufen'].includes(r.zahlungsstatus)).reduce((sum,r)=>sum+specialDiscountAmount(r),0);
    const reserved = allBookings.filter(bookingBlocksTable).reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    const capacity = basare.reduce((sum,b)=>sum+Number(b.max_tische||0),0);
    const now = new Date(); now.setHours(0,0,0,0);
    const upcoming = activeBasars.filter(b=>new Date(`${b.veranstaltungsdatum}T12:00:00`)>=now).sort((a,b)=>String(a.veranstaltungsdatum).localeCompare(String(b.veranstaltungsdatum)))[0];
    $('overviewActiveBasars').textContent = activeBasars.length;
    $('overviewNextBasar').textContent = upcoming ? `Nächster Termin: ${formatDate(upcoming.veranstaltungsdatum)}` : (basare.length ? 'Kein aktiver zukünftiger Termin' : 'Noch kein Basar angelegt');
    $('overviewOpenPayments').textContent = openRows.length;
    const overdueRows = openRows.filter(r=>deadlineInfo(r).state==='overdue');
    $('overviewOpenAmount').textContent = `${euro(openRows.reduce((sum,r)=>sum+payableAmount(r),0))} offen${overdueRows.length ? ` · ${overdueRows.length} überfällig` : ''}`;
    $('overviewPaidBookings').textContent = paidRows.length;
    $('overviewPaidAmount').textContent = `${euro(paidRows.reduce((sum,r)=>sum+payableAmount(r),0))} Einnahmen${discountTotal > 0 ? ` · ${euro(discountTotal)} Sonderrabatt` : ''}`;
    $('overviewReservedTables').textContent = reserved;
    $('overviewTotalCapacity').textContent = capacity ? `von ${capacity} Tischplätzen` : 'Noch keine Kapazität';

    const issues = [];
    const p = profileSnapshot || {};
    if (!p.telefon) issues.push('Telefonnummer fehlt im Veranstalterprofil.');
    if (!p.ueberweisung_aktiv && !p.paypal_link_aktiv) issues.push('Keine Zahlungsart ist aktiviert.');
    if (p.ueberweisung_aktiv && !p.iban) issues.push('Überweisung ist aktiv, aber es ist keine IBAN hinterlegt.');
    if (p.paypal_link_aktiv && !p.paypal_link) issues.push('PayPal-Link ist aktiv, aber kein Link hinterlegt.');
    if (!basare.length) issues.push('Lege deinen ersten Basar an.');
    else if (!publicBasars.length) issues.push(isApprovedOrganizer() ? 'Aktuell ist kein Basar öffentlich sichtbar.' : 'Dein Veranstalterkonto ist noch nicht für öffentliche Basare freigegeben.');
    const health = $('dashboardHealth');
    if (issues.length) {
      health.className = 'dashboard-health warning';
      health.innerHTML = `<strong>${issues.length===1?'Hinweis':'Hinweise'}</strong><span>${issues.map(escapeHtml).join(' · ')}</span>`;
    } else {
      health.className = 'dashboard-health good';
      health.innerHTML = '<strong>Alles bereit</strong><span>Profil, Zahlungsarten und mindestens ein öffentlicher Basar sind vollständig eingerichtet.</span>';
    }
  }

  async function loadDashboardOverview() {
    if (!basare.length) { allBookings = []; renderDashboardOverview(); renderBasarList(); return; }
    const ids = basare.map(b=>b.id);
    const { data, error } = await supabase.from('buchungen').select('id,basar_id,anzahl_tische,verkaufsbereich,preis,sonderrabatt_betrag,sonderrabatt_grund,zahlungsstatus,zahlungsfrist,created_at').in('basar_id', ids);
    if (error) throw error;
    allBookings = data || [];
    renderDashboardOverview();
    renderBasarList();
  }

  async function loadBasare() {
    clearError('basarError');
    const { data, error } = await supabase.from('basare').select('*').eq('veranstalter_id', currentUser.id).order('veranstaltungsdatum', { ascending: true });
    if (error) {
      console.error('Basare konnten nicht geladen werden:', error);
      const list = $('basarList');
      if (list) list.innerHTML = '<div class="empty-state">Die Basare konnten gerade nicht geladen werden. Bitte Seite neu laden. Falls der Fehler bleibt, prüfe die Datenbank-Migration.</div>';
      showError('dashboardError', humanizeError(error));
      throw error;
    }
    basare=data || [];
    if (!selectedBasarId || !basare.some(b => b.id === selectedBasarId)) { const active=basare.find(b=>b.aktiv) || basare[0]; selectedBasarId=active?.id || null; }
    await loadDashboardOverview();
    if (selectedBasarId) {
      $('onboardingBanner').classList.add('hidden');
      await loadSelectedBasar();
    } else {
      clearSelectedBasar();
      if (profileExists) {
        $('onboardingBanner').classList.remove('hidden');
        $('onboardingTitle').textContent = 'Schritt 2 von 2: Ersten Basar anlegen';
        $('onboardingText').textContent = 'Dein Veranstalterprofil ist bereit. Lege jetzt deinen ersten Basar mit Preisen und Buchungsregeln an.';
      }
    }
  }

  function renderBasarList() {
    const el=$('basarList');
    if (!basare.length) { el.innerHTML='<div class="empty-state">Noch kein Basar vorhanden. Lege deinen ersten Basar an.</div>'; return; }
    const organizerStatus = approvalStatus();
    el.innerHTML=basare.map(b=>{
      const st=getBasarBookingStats(b.id), max=Number(b.max_tische||0), full=max>0&&st.reserved>=max;
      let statusText='Entwurf', statusClass='draft';
      if (organizerStatus==='gesperrt') { statusText='Gesperrt'; statusClass='blocked'; }
      else if (!b.veroeffentlicht) { statusText='Entwurf'; statusClass='draft'; }
      else if (organizerStatus!=='freigegeben') { statusText='Wartet auf Freigabe'; statusClass='pending'; }
      else if (!b.aktiv) { statusText='Inaktiv'; statusClass='inactive'; }
      else if (full) { statusText='Ausgebucht'; statusClass='full'; }
      else { statusText='Öffentlich'; statusClass='active'; }
      const publication = b.veroeffentlicht ? 'Veröffentlichung aktiviert' : 'Nicht öffentlich';
      const areaText = b.verkaufsbereiche === 'kinder' ? 'Nur Kinder' : b.verkaufsbereiche === 'erwachsene' ? 'Nur Erwachsene' : (b.kontingent_modus === 'getrennt' ? `Kinder ${Number(b.max_tische_kinder||0)} · Erwachsene ${Number(b.max_tische_erwachsene||0)}` : 'Kinder & Erwachsene · gemeinsamer Pool');
      return `<button class="basar-list-item ${b.id===selectedBasarId?'selected':''}" data-basar-id="${b.id}" type="button"><div class="basar-list-main"><strong>${escapeHtml(b.name)}</strong><span>${escapeHtml(formatDate(b.veranstaltungsdatum))}${b.ort?' · '+escapeHtml(b.ort):''}</span><small>${st.reserved} von ${max} Tischen reserviert · ${escapeHtml(areaText)} · ${st.open} offen · ${st.paid} bezahlt${st.free ? ` · ${st.free} kostenfrei` : ''} · ${publication}${hasValidCoordinates(b)?' · 📍 Umkreissuche bereit':' · ⚠ Standort neu speichern'}</small></div><span class="status-chip ${statusClass}">${statusText}</span></button>`;
    }).join('');
    el.querySelectorAll('[data-basar-id]').forEach(btn=>btn.addEventListener('click', async()=>{
      const nextId=Number(btn.dataset.basarId);
      if (nextId !== selectedBasarId && isBasarEditorOpen() && !confirmDiscardBasarChanges()) return;
      if (nextId !== selectedBasarId) { $('basarFormCard').classList.add('hidden'); resetBasarFormDirty(); }
      selectedBasarId=nextId; renderBasarList();
      try{await loadSelectedBasar();}catch(e){console.error(e);showError('basarError',humanizeError(e));}
    }));
  }

  async function loadSelectedBasar() {
    const basar=basare.find(b=>b.id===selectedBasarId); if (!basar) return clearSelectedBasar();
    $('selectedBasarCard').classList.remove('hidden'); $('bookingCard').classList.remove('hidden'); $('waitlistCard')?.classList.remove('hidden');
    $('dashboardTitle').textContent=basar.name; const visibility = basar.veroeffentlicht && isApprovedOrganizer() ? (basar.aktiv ? 'Öffentlich' : 'Veröffentlicht, aber inaktiv') : (approvalStatus()==='gesperrt' ? 'Nicht sichtbar · Konto gesperrt' : basar.veroeffentlicht ? 'Wartet auf Freigabe' : 'Entwurf'); $('dashboardDetails').textContent=`${formatDate(basar.veranstaltungsdatum)} · ${basar.ort||''}`.replace(/ · $/,'')+` · ${visibility}`; $('dashboardTotal').textContent=basar.max_tische;
    await loadBookings();
    await loadFeedback();
  }
  function clearSelectedBasar(){ $('selectedBasarCard').classList.add('hidden'); $('bookingCard').classList.add('hidden'); $('waitlistCard')?.classList.add('hidden'); $('feedbackCard')?.classList.add('hidden'); $('feedbackNavLink')?.classList.add('hidden'); feedbackState=null; waitlist=[]; }

  async function loadBookings() {
    clearError('dashboardError');
    if ($('waitlistError')) clearError('waitlistError');

    // Verfügbarkeit aktualisieren. Ein Fehler hier darf die bestehende
    // Teilnehmerübersicht nicht komplett blockieren.
    if (selectedBasarId) {
      const { error: availabilityError } = await supabase.rpc('get_basar_availability', { p_basar_id: selectedBasarId });
      if (availabilityError) console.warn('Verfügbarkeit konnte nicht aktualisiert werden:', availabilityError);
    }

    const { data, error } = await supabase.from('buchungen').select('id,buchungsnummer,anzahl_tische,verkaufsbereich,kuchenspende,preis,sonderrabatt_betrag,sonderrabatt_grund,sonderrabatt_geaendert_at,vorname,nachname,strasse,hausnummer,plz,ort,email,telefon,zahlungsart,zahlungsstatus,status_vor_storno,zahlungsfrist,email_token,email_status,email_sent_at,email_last_error,veranstalter_email_status,veranstalter_email_sent_at,veranstalter_email_last_error,buchungsquelle,manuell_notiz,warteliste_id,ist_nachruecker,nachruecker_zahlungsfrist_at,zahlungserinnerung_letzte_at,zahlungserinnerung_letzte_art,zahlungserinnerung_manuell_at,zahlungserinnerung_auto_at,zahlungserinnerung_anzahl,zahlungserinnerung_last_error,zahlungserinnerung_auto_status,zahlungserinnerung_zweite_at,zahlungserinnerung_zweite_status,zahlungserinnerung_zweite_last_error,created_at').eq('basar_id',selectedBasarId).order('created_at',{ascending:false});

    if (error) {
      console.error('Buchungen konnten nicht geladen werden:', error);
      bookings=[];
      const message=humanizeError(error);
      showError('dashboardError', message);
      const rows=$('bookingRows');
      if (rows) rows.innerHTML=`<tr><td colspan="10">Buchungen konnten nicht geladen werden: ${escapeHtml(message)}</td></tr>`;
    } else {
      bookings=data||[];
      updateStats();
      renderBookings();
    }

    // Warteliste bewusst separat laden. Ein Fehler der neuen Wartelisten-RPC
    // darf die vorhandenen Buchungen nicht mehr auf "wird geladen" festhalten.
    const { data: waitData, error: waitError } = await supabase.rpc('get_waitlist_for_basar', { p_basar_id: selectedBasarId });
    if (waitError) {
      console.error('Warteliste konnte nicht geladen werden:', waitError);
      waitlist=[];
      const message=humanizeError(waitError);
      if ($('waitlistError')) showError('waitlistError', message);
      const rows=$('waitlistRows');
      if (rows) rows.innerHTML=`<tr><td colspan="9">Warteliste konnte nicht geladen werden: ${escapeHtml(message)}</td></tr>`;
    } else {
      waitlist=waitData||[];
      renderWaitlist();
      updateStats();
    }
  }

  function updateStats() {
    const basar=basare.find(b=>b.id===selectedBasarId); if(!basar)return;
    const blocking=bookings.filter(bookingBlocksTable);
    const booked=blocking.reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    const max=Number(basar.max_tische||0);
    const free=Math.max(0,max-booked);
    const openRows=bookings.filter(r=>r.zahlungsstatus==='offen' && !isFreeBooking(r));
    const open=openRows.length;
    const paidRows=bookings.filter(r=>r.zahlungsstatus==='bezahlt' && !isFreeBooking(r));
    const paidAmount=paidRows.reduce((sum,r)=>sum+payableAmount(r),0);
    const discountRows=bookings.filter(r=>!['storniert','abgelaufen'].includes(r.zahlungsstatus) && specialDiscountAmount(r)>0);
    const discountAmount=discountRows.reduce((sum,r)=>sum+specialDiscountAmount(r),0);
    const percent=max?Math.min(100,Math.round((booked/max)*100)):0;
    $('dashboardBooked').textContent=booked; $('dashboardFree').textContent=free; if ($('dashboardWaitlist')) $('dashboardWaitlist').textContent=waitlist.filter(w=>w.status==='wartet').length;
    const overdue=bookings.filter(r=>deadlineInfo(r).state==='overdue').length;
    $('dashboardOpen').textContent=open; $('dashboardOpen').title=overdue ? `${overdue} offene Zahlung${overdue===1?' ist':'en sind'} überfällig` : 'Keine überfälligen offenen Zahlungen';
    $('dashboardPaid').textContent=paidRows.length; $('dashboardRevenue').textContent=euro(paidAmount);
    if ($('dashboardDiscounts')) { $('dashboardDiscounts').textContent=euro(discountAmount); $('dashboardDiscounts').title=`${discountRows.length} Buchung${discountRows.length===1?'':'en'} mit Sonderrabatt`; }
    $('dashboardCapacityText').textContent=`${booked} von ${max} · ${percent} %`;
    $('dashboardCapacityFill').style.width=`${percent}%`;
    const childrenBooked=blocking.filter(r=>r.verkaufsbereich==='kinder').reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    const adultsBooked=blocking.filter(r=>r.verkaufsbereich==='erwachsene').reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    const bothBooked=blocking.filter(r=>r.verkaufsbereich==='beide').reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    const areaBox=$('dashboardAreaCapacity');
    if (basar.verkaufsbereiche==='kinder') {
      areaBox.innerHTML=`<span><strong>Kinder</strong>${childrenBooked} reserviert · ${Math.max(0,max-childrenBooked)} frei</span>`;
    } else if (basar.verkaufsbereiche==='erwachsene') {
      areaBox.innerHTML=`<span><strong>Erwachsene</strong>${adultsBooked} reserviert · ${Math.max(0,max-adultsBooked)} frei</span>`;
    } else if (basar.kontingent_modus==='getrennt') {
      const childMax=Number(basar.max_tische_kinder||0), adultMax=Number(basar.max_tische_erwachsene||0);
      areaBox.innerHTML=`<span><strong>🧸 Kinder</strong>${childrenBooked} / ${childMax} reserviert · ${Math.max(0,childMax-childrenBooked)} frei</span><span><strong>👕 Erwachsene</strong>${adultsBooked} / ${adultMax} reserviert · ${Math.max(0,adultMax-adultsBooked)} frei</span>`;
    } else {
      areaBox.innerHTML=`<span><strong>Kinder & Erwachsene</strong>Gemeinsamer Pool mit ${max} Tischen · ${free} frei${bothBooked ? ` · ${bothBooked} Tisch${bothBooked===1?'':'e'} gemischt` : ''}</span>`;
    }
  }

  function areaLabel(value) {
    if (value === 'kinder') return 'Kinder';
    if (value === 'erwachsene') return 'Erwachsene';
    if (value === 'beide') return 'Kinder & Erwachsene';
    return String(value || '—');
  }

  function paymentLabel(value) {
    if (value === 'paypal') return 'PayPal (online)';
    if (value === 'paypal_link') return 'PayPal-Link';
    if (value === 'bar') return 'Bar / vor Ort';
    return 'Überweisung';
  }

  function bookingSourceLabel(value) { return value === 'manuell' ? 'Manuell' : value === 'warteliste' ? 'Warteliste' : 'Online'; }

  function manualBookingBasar() { return basare.find(b => Number(b.id) === Number(selectedBasarId)) || null; }


  function formatClock(value) {
    if (!value) return '—';
    return `${String(value).slice(0,5)} Uhr`;
  }

  function subtractDaysFromDate(dateValue, days) {
    if (!dateValue) return '';
    const [year, month, day] = String(dateValue).split('-').map(Number);
    if (!year || !month || !day) return '';
    const d = new Date(year, month - 1, day, 12, 0, 0);
    d.setDate(d.getDate() - Number(days || 0));
    return new Intl.DateTimeFormat('de-DE', { day:'2-digit', month:'long', year:'numeric' }).format(d);
  }

  function printBlankBookingForm() {
    const basar = manualBookingBasar();
    if (!basar) return window.alert('Bitte zuerst einen Basar auswählen.');
    const p = profileSnapshot || {};
    const popup = window.open('', '_blank');
    if (!popup) return window.alert('Das Druckfenster wurde vom Browser blockiert. Bitte Pop-ups für diese Seite erlauben und erneut versuchen.');

    const eventAddress = [basar.veranstaltungsadresse, [basar.plz, basar.stadt].filter(Boolean).join(' ')].filter(Boolean).join(', ') || '—';
    const organizerAddress = [[p.strasse, p.hausnummer].filter(Boolean).join(' '), [p.plz, p.ort].filter(Boolean).join(' ')].filter(Boolean).join(', ') || '—';
    const setup = basar.aufbau_von || basar.aufbau_bis ? `${formatClock(basar.aufbau_von)} bis ${formatClock(basar.aufbau_bis)}` : '—';
    const sale = basar.verkauf_von || basar.verkauf_bis ? `${formatClock(basar.verkauf_von)} bis ${formatClock(basar.verkauf_bis)}` : '—';
    const cancelDate = subtractDaysFromDate(basar.veranstaltungsdatum, basar.stornofrist_tage ?? 14);
    const areas = basar.verkaufsbereiche === 'kinder'
      ? '<span class="check">☐ Kinder</span>'
      : basar.verkaufsbereiche === 'erwachsene'
        ? '<span class="check">☐ Erwachsene</span>'
        : basar.kontingent_modus === 'getrennt'
          ? '<span class="check">☐ Kinder</span><span class="check">☐ Erwachsene</span>'
          : '<span class="check">☐ Kinder</span><span class="check">☐ Erwachsene</span><span class="check">☐ Kinder & Erwachsene</span>';
    const paymentChoices = [
      p.ueberweisung_aktiv ? '<span class="check">☐ Überweisung</span>' : '',
      p.paypal_link_aktiv ? '<span class="check">☐ PayPal-Link</span>' : '',
      '<span class="check">☐ Bar / vor Ort</span>'
    ].filter(Boolean).join('');
    const transferRule = basar.uebertragung_erlaubt === false ? 'Eine Übertragung auf eine andere Person ist nicht erlaubt.' : 'Eine Übertragung auf eine andere Person ist nach vorheriger Information des Veranstalters möglich.';
    const standExtras = [
      basar.kleiderstaender_erlaubt === true ? 'Kleiderständer neben dem Tisch: erlaubt.' : basar.kleiderstaender_erlaubt === false ? 'Kleiderständer neben dem Tisch: nicht erlaubt.' : '',
      basar.zusaetzlicher_platz_erlaubt === true ? 'Zusätzlicher Platz neben dem Tisch: erlaubt.' : basar.zusaetzlicher_platz_erlaubt === false ? 'Zusätzlicher Platz neben dem Tisch: nicht erlaubt.' : ''
    ].filter(Boolean);
    const priceRows = [
      ['1 Tisch', euro(basar.preis_1_tisch || 0)],
      ['2 Tische', euro(basar.preis_2_tische || 0)],
      ['3 Tische', euro(basar.preis_3_tische || 0)]
    ].map(([label, value]) => `<span><strong>${label}</strong>${escapeHtml(value)}</span>`).join('');
    const logoUrl = new URL('logo-footer-v263.png', window.location.href).href;
    const privacyUrl = new URL('datenschutz.html', window.location.href).href;

    const terms = [
      'Mit Unterzeichnung wird die eingetragene Anzahl an Verkaufstischen verbindlich reserviert.',
      `Reguläre Zahlungsfrist: ${Number(basar.zahlungsfrist_tage ?? 14)} Tage. Bei einer Buchung weniger als ${Number(basar.kurzfristig_ab_tage ?? 14)} Tage vor der Veranstaltung beträgt die Zahlungsfrist ${Number(basar.kurzfristige_zahlungsfrist_tage ?? 3)} Tage, spätestens bis zum Veranstaltungstag.`,
      cancelDate ? `Eine kostenlose Stornierung ist bis ${escapeHtml(cancelDate)} möglich. Danach besteht kein Anspruch auf Rückerstattung bereits geleisteter Zahlungen.` : '',
      transferRule,
      Number(basar.kuchenrabatt || 0) > 0 ? `Bei zugesagter Kuchenspende wird der Buchungspreis einmalig um ${escapeHtml(euro(basar.kuchenrabatt))} reduziert. Wird der zugesagte Kuchen nicht erbracht, wird eine Gebühr von ${escapeHtml(euro(basar.kuchennachgebuehr || 0))} fällig.` : ''
    ].filter(Boolean).map((t, i) => `<li>${t}</li>`).join('');

    const html = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Blanko-Reservierungsformular - ${escapeHtml(basar.name || 'Basar')}</title>
<style>
  :root{--navy:#1f3550;--terracotta:#b76045;--cream:#f7f1e7;--line:#cfc7bb;--text:#20262d;}
  *{box-sizing:border-box} body{margin:0;background:#ece8e1;color:var(--text);font-family:Arial,Helvetica,sans-serif}
  .toolbar{position:sticky;top:0;z-index:5;display:flex;gap:10px;justify-content:center;padding:12px;background:#1f3550}
  .toolbar button{border:0;border-radius:8px;padding:10px 16px;font-size:15px;font-weight:700;cursor:pointer;background:#fff;color:#1f3550}
  .page{width:210mm;min-height:297mm;margin:18px auto;background:#fff;padding:13mm 14mm 12mm;box-shadow:0 8px 28px rgba(0,0,0,.12)}
  .head{display:flex;align-items:center;gap:18px;padding-bottom:11px;border-bottom:2px solid var(--terracotta)}
  .head img{width:68px;height:68px;object-fit:contain}.head h1{margin:0;color:var(--navy);font-size:22px}.head p{margin:4px 0 0;color:#68717a;font-size:12px}
  .section{margin-top:13px}.section-title{background:var(--cream);color:var(--navy);font-size:13px;font-weight:800;padding:7px 9px;border-left:4px solid var(--terracotta);margin-bottom:8px}
  .grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 14px}.item{font-size:11.5px;line-height:1.35}.item span{display:block;color:#68717a;font-size:9.5px;text-transform:uppercase;letter-spacing:.04em;margin-bottom:2px}.item strong{font-size:11.5px}.full{grid-column:1/-1}
  .fields{display:grid;grid-template-columns:1fr 1fr;gap:10px 14px}.field label{display:block;font-size:9.5px;color:#68717a;margin-bottom:2px}.line{height:22px;border-bottom:1px solid #4d555c}.field.full{grid-column:1/-1}
  .checks{display:flex;flex-wrap:wrap;gap:8px 18px;font-size:11.5px;min-height:22px;align-items:center}.check{white-space:nowrap}
  .price-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:7px}.price-grid span{border:1px solid var(--line);border-radius:6px;padding:7px 8px;font-size:10.5px}.price-grid strong{display:block;color:var(--navy);margin-bottom:2px}
  .note{font-size:10px;line-height:1.4;color:#4d555c}.rules{margin:0;padding-left:18px;font-size:9.7px;line-height:1.45}.rules li{margin:0 0 4px}.rule-box{border:1px solid var(--line);border-radius:7px;padding:8px 10px;font-size:9.7px;line-height:1.4;margin-top:7px}
  .signatures{display:grid;grid-template-columns:1fr 1fr;gap:20px;margin-top:18px}.sig{padding-top:26px;border-bottom:1px solid #4d555c;font-size:9px;color:#68717a;padding-bottom:3px}
  .admin-only{margin-top:12px;border:1px dashed #a8a095;padding:8px 10px;border-radius:7px}.admin-only strong{font-size:10px;color:var(--navy)}
  .footer{margin-top:12px;padding-top:8px;border-top:1px solid #ddd;font-size:8.7px;color:#6f757b;line-height:1.35}
  @media print{body{background:#fff}.toolbar{display:none}.page{margin:0;box-shadow:none;width:auto;min-height:auto;padding:10mm 12mm 9mm}@page{size:A4;margin:0}}
</style></head><body>
<div class="toolbar"><button onclick="window.print()">Drucken / als PDF speichern</button><button onclick="window.close()">Schließen</button></div>
<main class="page">
  <header class="head"><img src="${escapeHtml(logoUrl)}" alt="Basar Tischbörse"><div><h1>Reservierungsformular & Teilnahmevereinbarung</h1><p>Blanko-Formular zum handschriftlichen Ausfüllen</p></div></header>

  <section class="section"><div class="section-title">Veranstaltung</div><div class="grid">
    <div class="item"><span>Basar</span><strong>${escapeHtml(basar.name || '—')}</strong></div>
    <div class="item"><span>Datum</span><strong>${escapeHtml(formatDate(basar.veranstaltungsdatum) || '—')}</strong></div>
    <div class="item"><span>Veranstaltungsort</span><strong>${escapeHtml(basar.ort || '—')}</strong></div>
    <div class="item"><span>Adresse</span><strong>${escapeHtml(eventAddress)}</strong></div>
    <div class="item"><span>Aufbauzeit</span><strong>${escapeHtml(setup)}</strong></div>
    <div class="item"><span>Verkaufszeit</span><strong>${escapeHtml(sale)}</strong></div>
  </div></section>

  <section class="section"><div class="section-title">Teilnehmerdaten</div><div class="fields">
    <div class="field"><label>Vorname</label><div class="line"></div></div><div class="field"><label>Nachname</label><div class="line"></div></div>
    <div class="field"><label>Straße</label><div class="line"></div></div><div class="field"><label>Hausnummer</label><div class="line"></div></div>
    <div class="field"><label>PLZ</label><div class="line"></div></div><div class="field"><label>Ort</label><div class="line"></div></div>
    <div class="field"><label>E-Mail</label><div class="line"></div></div><div class="field"><label>Telefon</label><div class="line"></div></div>
  </div></section>

  <section class="section"><div class="section-title">Reservierung</div><div class="grid">
    <div class="item"><span>Anzahl Tische</span><div class="checks"><span class="check">☐ 1 Tisch</span><span class="check">☐ 2 Tische</span><span class="check">☐ 3 Tische</span></div></div>
    <div class="item"><span>Verkaufsbereich</span><div class="checks">${areas}</div></div>
    <div class="item"><span>Kuchenspende</span><div class="checks"><span class="check">☐ Ja</span><span class="check">☐ Nein</span></div></div>
    <div class="item"><span>Zahlungsart</span><div class="checks">${paymentChoices}</div></div>
    <div class="item"><span>Gesamtbetrag</span><div class="line"></div></div><div class="item"><span>Zahlungsfrist</span><div class="line"></div></div>
  </div>
  <div class="price-grid" style="margin-top:8px">${priceRows}<span><strong>Kuchenrabatt</strong>${escapeHtml(euro(basar.kuchenrabatt || 0))}</span></div></section>

  <section class="section"><div class="section-title">Stand- und Verkaufsregeln</div>
    ${basar.erlaubte_waren ? `<div class="rule-box"><strong>Erlaubte Waren:</strong> ${escapeHtml(basar.erlaubte_waren)}</div>` : ''}
    ${standExtras.length ? `<div class="rule-box">${standExtras.map(escapeHtml).join('<br>')}</div>` : ''}
    ${basar.standregeln ? `<div class="rule-box"><strong>Standregeln:</strong> ${escapeHtml(basar.standregeln).replaceAll('\n','<br>')}</div>` : ''}
    ${basar.zusatzregeln ? `<div class="rule-box"><strong>Zusätzliche Regeln:</strong> ${escapeHtml(basar.zusatzregeln).replaceAll('\n','<br>')}</div>` : ''}
  </section>

  <section class="section"><div class="section-title">Teilnahmebedingungen</div><ol class="rules">${terms}</ol></section>

  <section class="section"><div class="section-title">Veranstalter / Vertragspartner</div><div class="grid">
    <div class="item"><span>Name</span><strong>${escapeHtml(p.name || '—')}</strong></div><div class="item"><span>Adresse</span><strong>${escapeHtml(organizerAddress)}</strong></div>
    <div class="item"><span>Telefon</span><strong>${escapeHtml(p.telefon || '—')}</strong></div><div class="item"><span>E-Mail</span><strong>${escapeHtml(p.email || currentUser?.email || '—')}</strong></div>
  </div></section>

  <div class="signatures"><div class="sig">Ort, Datum</div><div class="sig">Unterschrift Teilnehmer</div></div>
  <div class="admin-only"><strong>Nur für den Veranstalter:</strong><div class="checks" style="margin-top:5px"><span class="check">Buchungsnummer: __________________</span><span class="check">☐ offen</span><span class="check">☐ bezahlt</span><span class="check">☐ im System erfasst</span></div></div>
  <div class="footer">Die auf diesem Formular erfassten Daten werden vom Veranstalter zur Reservierung und Organisation der Veranstaltung in der Basar Tischbörse verarbeitet. Datenschutzhinweise: ${escapeHtml(privacyUrl)}<br>Basar Tischbörse · Finden. Buchen. Veranstalten. · basar-tischboerse.pages.dev</div>
</main></body></html>`;

    popup.document.open();
    popup.document.write(html);
    popup.document.close();
    popup.focus();
  }


  function printCakeAllergenForm(booking = null) {
    const basar = manualBookingBasar();
    if (!basar) return window.alert('Bitte zuerst einen Basar auswählen.');
    if (booking && !booking.kuchenspende) return window.alert('Für diese Buchung ist keine Kuchenspende hinterlegt.');
    const p = profileSnapshot || {};
    const popup = window.open('', '_blank');
    if (!popup) return window.alert('Das Druckfenster wurde vom Browser blockiert. Bitte Pop-ups für diese Seite erlauben und erneut versuchen.');

    const eventAddress = [basar.veranstaltungsadresse, [basar.plz, basar.stadt].filter(Boolean).join(' ')].filter(Boolean).join(', ') || '—';
    const donorName = booking ? `${booking.vorname || ''} ${booking.nachname || ''}`.trim() : '';
    const bookingNo = booking?.buchungsnummer || '';
    const organizerContact = [p.name, p.email, p.telefon].filter(Boolean).join(' · ');
    const logoUrl = new URL('logo-footer-v263.png', window.location.href).href;
    const allergens = [
      'Glutenhaltiges Getreide (z. B. Weizen, Roggen, Gerste, Hafer, Dinkel)',
      'Krebstiere',
      'Eier',
      'Fisch',
      'Erdnüsse',
      'Soja',
      'Milch / Laktose',
      'Schalenfrüchte / Nüsse (z. B. Mandeln, Haselnüsse, Walnüsse)',
      'Sellerie',
      'Senf',
      'Sesam',
      'Schwefeldioxid / Sulfite',
      'Lupinen',
      'Weichtiere'
    ];
    const allergenRows = allergens.map(label => `<label class="allergen"><span class="box">☐</span><span>${escapeHtml(label)}</span></label>`).join('');
    const html = `<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Kuchen- und Allergeninformation - ${escapeHtml(basar.name || 'Basar')}</title>
<style>
  :root{--navy:#1f3550;--terracotta:#b76045;--cream:#f7f1e7;--line:#cfc7bb;--text:#20262d;--muted:#68717a}
  *{box-sizing:border-box} body{margin:0;background:#ece8e1;color:var(--text);font-family:Arial,Helvetica,sans-serif}
  .toolbar{position:sticky;top:0;z-index:5;display:flex;gap:10px;justify-content:center;padding:12px;background:var(--navy)}
  .toolbar button{border:0;border-radius:8px;padding:10px 16px;font-size:15px;font-weight:700;cursor:pointer;background:#fff;color:var(--navy)}
  .page{width:210mm;min-height:297mm;margin:18px auto;background:#fff;padding:14mm 15mm 12mm;box-shadow:0 8px 28px rgba(0,0,0,.12)}
  .head{display:flex;align-items:center;gap:18px;padding-bottom:10px;border-bottom:2px solid var(--terracotta)}
  .head img{width:64px;height:64px;object-fit:contain}.head h1{margin:0;color:var(--navy);font-size:22px}.head p{margin:4px 0 0;color:var(--muted);font-size:11px;line-height:1.45}
  .notice{margin:12px 0;padding:9px 11px;background:var(--cream);border-left:4px solid var(--terracotta);font-size:11px;line-height:1.45}
  .event{display:grid;grid-template-columns:1fr 1fr;gap:7px 14px;margin-top:12px}.event div{font-size:11px}.event span{display:block;color:var(--muted);font-size:9px;text-transform:uppercase;letter-spacing:.04em}.event strong{display:block;margin-top:2px}
  .section{margin-top:15px}.section h2{margin:0 0 8px;background:var(--cream);color:var(--navy);font-size:13px;padding:7px 9px;border-left:4px solid var(--terracotta)}
  .field{margin-top:8px}.field label{display:block;font-size:10px;color:var(--muted);margin-bottom:3px}.line{height:23px;border-bottom:1px solid #555}.lines{height:70px;background:repeating-linear-gradient(to bottom,transparent 0,transparent 22px,#777 23px,#777 24px)}
  .allergens{display:grid;grid-template-columns:1fr 1fr;gap:7px 18px}.allergen{display:flex;gap:7px;align-items:flex-start;font-size:10.5px;line-height:1.35}.box{font-size:16px;line-height:1}
  .signature{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:18px}.signature div{border-top:1px solid #555;padding-top:4px;font-size:9px;color:var(--muted)}
  .visitor{margin-top:17px;padding:11px;border:1px solid #d9cbbb;border-radius:8px;background:#fffdf9}.visitor strong{color:var(--navy);font-size:11px}.visitor p{margin:4px 0 0;font-size:9.7px;line-height:1.45}
  .footer{margin-top:14px;padding-top:8px;border-top:1px solid var(--line);font-size:8.5px;color:#777;line-height:1.4}
  @media print{body{background:#fff}.toolbar{display:none}.page{margin:0;box-shadow:none;width:auto;min-height:auto;padding:10mm 12mm}.notice{-webkit-print-color-adjust:exact;print-color-adjust:exact}.section h2{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
</style></head><body>
<div class="toolbar"><button onclick="window.print()">Drucken / als PDF speichern</button><button onclick="window.close()">Schließen</button></div>
<main class="page">
  <div class="head"><img src="${escapeHtml(logoUrl)}" alt="Basar Tischbörse"><div><h1>Kuchen- &amp; Allergeninformation</h1><p>Bitte von der Kuchenspenderin / dem Kuchenspender ausfüllen und am Veranstaltungstag zusammen mit dem Kuchen abgeben.</p></div></div>
  <div class="notice"><strong>Für die Ausgabe am Kuchenbuffet:</strong> Dieses Blatt kann nach dem Ausfüllen gut sichtbar beim jeweiligen Kuchen ausgelegt werden, damit Besucher die Zutaten- und Allergenangaben einsehen können.</div>
  <div class="event">
    <div><span>Veranstaltung</span><strong>${escapeHtml(basar.name || '—')}</strong></div>
    <div><span>Datum</span><strong>${escapeHtml(formatDate(basar.veranstaltungsdatum) || '—')}</strong></div>
    <div><span>Ort</span><strong>${escapeHtml(basar.ort || '—')}</strong></div>
    <div><span>Adresse</span><strong>${escapeHtml(eventAddress)}</strong></div>
    ${bookingNo ? `<div><span>Buchungsnummer</span><strong>${escapeHtml(bookingNo)}</strong></div>` : ''}
    <div><span>Kuchenspender/in</span><strong>${donorName ? escapeHtml(donorName) : '____________________________'}</strong></div>
  </div>
  <section class="section"><h2>1. Kuchen / Gebäck</h2>
    <div class="field"><label>Bezeichnung des Kuchens / Gebäcks</label><div class="line"></div></div>
    <div class="field"><label>Verwendete Zutaten – bitte möglichst vollständig angeben</label><div class="lines"></div></div>
  </section>
  <section class="section"><h2>2. Allergene – bitte Zutreffendes ankreuzen</h2><div class="allergens">${allergenRows}</div></section>
  <section class="section"><h2>3. Weitere Hinweise</h2>
    <div class="field"><label>Kann Spuren enthalten von / mögliche Kreuzkontakte</label><div class="line"></div></div>
    <div class="field"><label>Sonstige Hinweise, z. B. Alkohol, Süßungsmittel oder besondere Zutaten</label><div class="line"></div></div>
  </section>
  <div class="signature"><div>Datum</div><div>Unterschrift Kuchenspender/in</div></div>
  <div class="visitor"><strong>Hinweis für Besucher</strong><p>Die Angaben wurden von der Kuchenspenderin / dem Kuchenspender nach bestem Wissen gemacht. Bei selbst zubereiteten Speisen können unbeabsichtigte Kreuzkontakte nicht sicher ausgeschlossen werden. Bei starken Allergien oder Unsicherheit bitte im Zweifel nicht verzehren und beim Veranstalter nachfragen.</p></div>
  <div class="footer">Veranstalter: ${escapeHtml(organizerContact || '—')} · Basar Tischbörse · basar-tischboerse.pages.dev<br>Die Allergenliste orientiert sich an Anhang II der EU-Lebensmittelinformationsverordnung (EU) Nr. 1169/2011. Dieses Formular ersetzt keine individuelle lebensmittelrechtliche Prüfung.</div>
</main></body></html>`;
    popup.document.open(); popup.document.write(html); popup.document.close();
  }

  function getManualAreaFree(basar, area) {
    const blocking = bookings.filter(bookingBlocksTable);
    const totalBooked = blocking.reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    if (basar?.verkaufsbereiche === 'beide' && basar?.kontingent_modus === 'getrennt') {
      const used = blocking.filter(r=>r.verkaufsbereich===area).reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
      const max = area === 'kinder' ? Number(basar.max_tische_kinder||0) : Number(basar.max_tische_erwachsene||0);
      return Math.max(0, max-used);
    }
    return Math.max(0, Number(basar?.max_tische||0)-totalBooked);
  }

  function manualBookingPrice(basar, tables, cake) {
    const base = tables === 1 ? Number(basar?.preis_1_tisch||0) : tables === 2 ? Number(basar?.preis_2_tische||0) : Number(basar?.preis_3_tische||0);
    const discount = cake ? Number(basar?.kuchenrabatt||0) : 0;
    return Math.max(0, base-discount);
  }

  function populateManualBookingOptions() {
    const basar = manualBookingBasar(); if (!basar) return;
    const area = $('manualArea');
    const allowed = basar.verkaufsbereiche === 'kinder' ? [['kinder','Kinder']] : basar.verkaufsbereiche === 'erwachsene' ? [['erwachsene','Erwachsene']] : [['kinder','Kinder'],['erwachsene','Erwachsene']];
    area.innerHTML = allowed.map(([value,label])=>`<option value="${value}">${label}</option>`).join('');
    const payment = $('manualPaymentMethod');
    const options = [];
    if (profileSnapshot?.ueberweisung_aktiv && profileSnapshot?.iban) options.push(['ueberweisung','Überweisung']);
    if (profileSnapshot?.paypal_link_aktiv && profileSnapshot?.paypal_link) options.push(['paypal_link','PayPal-Link']);
    options.push(['bar','Bar / vor Ort']);
    payment.innerHTML = options.map(([value,label])=>`<option value="${value}">${label}</option>`).join('');
    updateManualBookingSummary();
  }

  function updateManualBookingSummary() {
    const basar = manualBookingBasar(); if (!basar || !$('manualBookingSummary')) return;
    const tables = Number($('manualTables').value||1);
    const area = $('manualArea').value || (basar.verkaufsbereiche === 'erwachsene' ? 'erwachsene' : 'kinder');
    const cake = $('manualCake').value === 'true';
    const free = getManualAreaFree(basar, area);
    const price = manualBookingPrice(basar, tables, cake);
    const areaName = area === 'kinder' ? 'Kinder' : 'Erwachsene';
    const warning = tables > free ? ' · Nicht genügend Tische frei' : '';
    $('manualBookingSummary').classList.toggle('warning', tables > free);
    $('manualBookingSummary').innerHTML = `<strong>${tables} ${tables===1?'Tisch':'Tische'} · ${escapeHtml(areaName)} · ${euro(price)}</strong><span>${free} Tische in diesem Bereich frei${warning}</span>`;
  }

  function openManualBooking() {
    const basar = manualBookingBasar();
    if (!basar) return showError('dashboardError','Bitte zuerst einen Basar auswählen.');
    clearError('manualBookingError');
    $('manualBookingForm').reset();
    $('manualBookingBasarName').textContent = `${basar.name} · ${formatDate(basar.veranstaltungsdatum)}`;
    $('manualTables').value='1'; $('manualCake').value='false'; $('manualPaymentStatus').value='offen'; $('manualSendEmail').checked=true;
    populateManualBookingOptions();
    $('manualBookingModal').classList.remove('hidden');
    setTimeout(()=>$('manualFirstName').focus(),0);
  }

  function closeManualBooking() { $('manualBookingModal').classList.add('hidden'); clearError('manualBookingError'); }

  async function sendBookingConfirmationEmail(booking, { force = false, showMessage = true } = {}) {
    const email = String(booking?.email || '').trim();
    if (!email) throw new Error('Für diese Buchung ist keine E-Mail-Adresse hinterlegt.');
    const token = String(booking?.email_token || '').trim();
    if (!/^[0-9a-f-]{36}$/i.test(token)) throw new Error('Der E-Mail-Schlüssel der Buchung fehlt. Bitte die Buchungsliste aktualisieren.');
    const bookingId = Number(booking?.id ?? booking?.buchung_id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) throw new Error('Ungültige Buchungs-ID.');

    const { data, error } = await supabase.functions.invoke('send-booking-email', {
      body: {
        booking_id: bookingId,
        email_token: token,
        force: !!force,
        participant_only: true
      }
    });
    if (error) throw new Error(error.message || 'Die Bestätigungs-E-Mail konnte nicht versendet werden.');
    if (data?.error) throw new Error(data.error);
    if (showMessage) window.alert(`Bestätigungs-E-Mail wurde an ${email} versendet.`);
    return data;
  }

  async function saveManualBooking(event) {
    event.preventDefault(); clearError('manualBookingError');
    const basar = manualBookingBasar(); if (!basar) return showError('manualBookingError','Der ausgewählte Basar wurde nicht gefunden.');
    const tables = Number($('manualTables').value);
    const area = $('manualArea').value;
    if (tables > getManualAreaFree(basar, area)) return showError('manualBookingError','Für diesen Bereich sind nicht genügend freie Tische vorhanden.');
    const first = $('manualFirstName').value.trim(), last = $('manualLastName').value.trim();
    if (!first || !last) return showError('manualBookingError','Bitte Vor- und Nachname eintragen.');
    const email = $('manualEmail').value.trim();
    const sendEmailNow = $('manualSendEmail').checked;
    if (sendEmailNow && !email) return showError('manualBookingError','Bitte eine E-Mail-Adresse eintragen oder den automatischen E-Mail-Versand deaktivieren.');
    const payload = {
      p_basar_id:selectedBasarId, p_anzahl_tische:tables, p_verkaufsbereich:area, p_kuchenspende:$('manualCake').value==='true',
      p_vorname:first, p_nachname:last, p_strasse:$('manualStreet').value.trim(), p_hausnummer:$('manualHouseNumber').value.trim(),
      p_plz:$('manualZip').value.trim(), p_ort:$('manualCity').value.trim(), p_email:email, p_telefon:$('manualPhone').value.trim(),
      p_zahlungsart:$('manualPaymentMethod').value, p_zahlungsstatus:$('manualPaymentStatus').value, p_notiz:$('manualNote').value.trim()
    };
    const button=$('saveManualBookingButton'); button.disabled=true; button.textContent='Wird gespeichert …';
    try {
      const { data, error } = await supabase.rpc('create_manual_buchung', payload);
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      let mailError = null;
      if (sendEmailNow) {
        button.textContent='E-Mail wird versendet …';
        try {
          await sendBookingConfirmationEmail({ id: result?.buchung_id, email_token: result?.email_token, email }, { showMessage:false });
        } catch (error) {
          console.error('Manuelle Buchung gespeichert, E-Mail-Versand fehlgeschlagen:', error);
          mailError = error;
        }
      }
      closeManualBooking();
      await loadBookings(); await loadDashboardOverview();
      if (mailError) {
        window.alert(`Manuelle Buchung ${result?.buchungsnummer || ''} wurde gespeichert.\n\nDie Bestätigungs-E-Mail konnte jedoch nicht versendet werden. Öffne die Buchung und klicke auf „Bestätigungs-E-Mail senden“.\n\nFehler: ${humanizeError(mailError)}`.trim());
      } else if (sendEmailNow) {
        window.alert(`Manuelle Buchung ${result?.buchungsnummer || ''} wurde gespeichert.\nDie vollständige Bestätigungs-E-Mail wurde an ${email} versendet.`.trim());
      } else {
        window.alert(`Manuelle Buchung ${result?.buchungsnummer || ''} wurde gespeichert. Die E-Mail kannst du später über „Öffnen“ versenden.`.trim());
      }
    } catch (error) { console.error(error); showError('manualBookingError',humanizeError(error)); }
    finally { button.disabled=false; button.textContent='Manuelle Buchung speichern'; }
  }

  function waitlistFreeForArea(area) {
    const basar = basare.find(b=>Number(b.id)===Number(selectedBasarId));
    if (!basar) return 0;
    const blocking = bookings.filter(bookingBlocksTable);
    const totalBooked = blocking.reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
    if (basar.verkaufsbereiche==='beide' && basar.kontingent_modus==='getrennt') {
      const areaBooked = blocking.filter(r=>r.verkaufsbereich===area).reduce((sum,r)=>sum+Number(r.anzahl_tische||0),0);
      const max = area==='kinder' ? Number(basar.max_tische_kinder||0) : Number(basar.max_tische_erwachsene||0);
      return Math.max(0,max-areaBooked);
    }
    return Math.max(0,Number(basar.max_tische||0)-totalBooked);
  }

  function updateNachrueckerRuleFields() {
    const mode = $('nachrueckerKurzfristigModus')?.value || 'feste_frist';
    $('nachrueckerFixTageVorherField')?.classList.toggle('hidden', mode !== 'feste_frist');
    $('nachrueckerFixUhrzeitField')?.classList.toggle('hidden', mode !== 'feste_frist');
    $('nachrueckerKurzfristigStundenField')?.classList.toggle('hidden', mode !== 'stunden');
    $('nachrueckerFallbackField')?.classList.toggle('hidden', mode === 'vor_ort');
  }

  function nachrueckerRuleSummary(basar) {
    if (!basar) return 'Nachrückregel wird aus den Basar-Einstellungen übernommen.';
    const standard = Number(basar.nachruecker_standard_stunden ?? 48);
    const ab = Number(basar.nachruecker_kurzfristig_ab_tage ?? 2);
    const mode = basar.nachruecker_kurzfristig_modus || 'feste_frist';
    let shortText = '';
    if (mode === 'vor_ort') shortText = 'Zahlung vor Ort';
    else if (mode === 'stunden') shortText = `${Number(basar.nachruecker_kurzfristig_stunden ?? 12)} Stunden nach dem Nachrücken`;
    else shortText = `${Number(basar.nachruecker_feste_tage_vorher ?? 1) === 1 ? 'Vortag' : `${Number(basar.nachruecker_feste_tage_vorher ?? 1)} Tage vorher`} um ${String(basar.nachruecker_feste_uhrzeit || '12:00').slice(0,5)} Uhr`;
    const fallback = mode === 'vor_ort' ? '' : ((basar.nachruecker_fallback || 'vor_ort') === 'vor_ort' ? ' · falls Frist nicht mehr möglich: Zahlung vor Ort' : ' · falls Frist nicht mehr möglich: kein Nachrücken');
    return `Normal: ${standard} Std. · ab ${ab} Tag${ab===1?'':'en'} vorher: ${shortText}${fallback}`;
  }

  function waitlistStatusLabel(row) {
    if (row.status==='wartet') return 'Wartet';
    if (row.status==='angebot') return row.nachruecker_zahlungsfrist_at ? 'Nachgerückt · Frist läuft' : 'Nachgerückt · Zahlung vor Ort';
    if (row.status==='gebucht') return 'Gebucht / bezahlt';
    if (row.status==='abgelaufen') return 'Zahlungsfrist abgelaufen';
    if (row.status==='storniert') return 'Buchung storniert';
    if (row.status==='entfernt') return 'Entfernt';
    return row.status || '—';
  }

  function renderWaitlist() {
    const rows = $('waitlistRows');
    if (!rows) return;
    const waiting = waitlist.filter(w=>w.status==='wartet').length;
    if ($('waitlistResultCount')) $('waitlistResultCount').textContent = `${waiting} wartend · ${waitlist.length} insgesamt`;
    const ruleSummary = $('waitlistRuleSummary');
    if (ruleSummary) ruleSummary.innerHTML = `<strong>Nachrückregel:</strong> ${escapeHtml(nachrueckerRuleSummary(basare.find(b=>Number(b.id)===Number(selectedBasarId))))}. Zeitgebundene Nachrückbuchungen laufen nach Fristablauf automatisch ab.`;
    if (!waitlist.length) { rows.innerHTML='<tr><td colspan="9">Noch niemand auf der Warteliste.</td></tr>'; return; }
    rows.innerHTML = waitlist.map(w=>{
      const free = waitlistFreeForArea(w.verkaufsbereich);
      const canPromote = w.status==='wartet' && Number(w.anzahl_tische||0) <= free;
      const position = w.status==='wartet' && w.position ? `#${w.position}` : '—';
      const bookingInfo = w.buchungsnummer ? `<small class="deadline-note">${escapeHtml(w.buchungsnummer)}</small>` : '';
      const deadline = w.nachruecker_zahlungsfrist_at ? `<small class="deadline-note">bis ${escapeHtml(formatDateTime(w.nachruecker_zahlungsfrist_at))}</small>` : '';
      let actions = '—';
      if (w.status==='wartet') {
        actions = `<button class="table-button" type="button" data-action="promote-waitlist" data-waitlist-id="${w.id}" ${canPromote?'':`disabled title="Nur ${free} Tisch${free===1?'':'e'} frei"`}>Nachrücken lassen</button> <button class="table-button" type="button" data-action="remove-waitlist" data-waitlist-id="${w.id}">Entfernen</button>`;
      } else if (w.buchung_id) {
        actions = `<button class="table-button" type="button" data-action="open-booking" data-booking-id="${w.buchung_id}">Buchung öffnen</button>`;
      }
      return `<tr class="${['abgelaufen','storniert','entfernt'].includes(w.status)?'muted-row':''}"><td><strong>${position}</strong></td><td><strong>${escapeHtml(w.wartelisten_nummer)}</strong>${bookingInfo}</td><td>${escapeHtml(`${w.vorname} ${w.nachname}`)}<small class="deadline-note">${escapeHtml(w.email||'')}</small></td><td>${w.anzahl_tische}</td><td>${areaLabel(w.verkaufsbereich)}</td><td>${w.kuchenspende?'Ja':'Nein'}</td><td>${formatDateTime(w.created_at)}</td><td><span class="badge">${escapeHtml(waitlistStatusLabel(w))}</span>${deadline}</td><td>${actions}</td></tr>`;
    }).join('');
  }

  async function promoteWaitlistEntry(id) {
    const row = waitlist.find(w=>Number(w.id)===Number(id));
    if (!row) return;
    const free = waitlistFreeForArea(row.verkaufsbereich);
    if (Number(row.anzahl_tische||0) > free) return window.alert(`Aktuell sind nur ${free} passende Tische frei. Dieser Eintrag benötigt ${row.anzahl_tische}.`);
    const basar = basare.find(b=>Number(b.id)===Number(selectedBasarId));
    if (!window.confirm(`${row.vorname} ${row.nachname} jetzt nachrücken lassen?

Es entsteht eine verbindliche Buchung.
Zahlungsregel: ${nachrueckerRuleSummary(basar)}

Die tatsächlich angewendete Frist wird serverseitig berechnet und anschließend angezeigt.`)) return;
    try {
      const { data, error } = await supabase.rpc('promote_waitlist_entry', { p_warteliste_id: row.id });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      if (!result?.buchung_id || !result?.email_token) throw new Error('Nachrückbuchung wurde nicht vollständig angelegt.');
      const { data: emailData, error: emailError } = await supabase.functions.invoke('send-booking-email', { body: { booking_id: result.buchung_id, email_token: result.email_token, participant_only: true } });
      if (emailError || emailData?.error) {
        console.error(emailError || emailData?.error);
        window.alert(`Nachrückbuchung ${result.buchungsnummer} wurde angelegt. Die E-Mail konnte jedoch nicht automatisch versendet werden. Bitte öffne die Buchung und sende die Bestätigung erneut.`);
      } else {
        const paymentLine = Number(result.preis || 0) <= 0
          ? 'Keine Zahlung erforderlich (kostenfrei).'
          : result.nachruecker_zahlungsfrist_at
            ? `Zahlungsfrist: ${formatDateTime(result.nachruecker_zahlungsfrist_at)}`
            : 'Zahlung: vor Ort beim Basar.';
        window.alert(`${row.vorname} ${row.nachname} ist nachgerückt.

Buchung: ${result.buchungsnummer}
${paymentLine}
Die Bestätigung wurde per E-Mail versendet.`);
      }
      await loadBookings(); await loadDashboardOverview();
    } catch (error) {
      console.error(error); window.alert(`Nachrücken nicht möglich.

${humanizeError(error)}`);
      await loadBookings().catch(console.error);
    }
  }

  async function removeWaitlistEntry(id) {
    const row = waitlist.find(w=>Number(w.id)===Number(id));
    if (!row || row.status!=='wartet') return;
    if (!window.confirm(`${row.vorname} ${row.nachname} wirklich von der Warteliste entfernen?`)) return;
    try {
      const { error } = await supabase.rpc('remove_waitlist_entry', { p_warteliste_id: row.id });
      if (error) throw error;
      await loadBookings();
    } catch (error) { console.error(error); window.alert(humanizeError(error)); }
  }

  function getFilteredBookings() {
    const statusFilter = $('bookingFilter').value;
    const paymentFilter = $('paymentFilter').value;
    const areaFilter = $('areaFilter').value;
    const cakeFilter = $('cakeFilter').value;
    const sourceFilter = $('sourceFilter').value;
    const search = $('bookingSearch').value.trim().toLocaleLowerCase('de-DE');

    return bookings.filter(r => {
      const deadline = deadlineInfo(r);
      const fullName = `${r.vorname || ''} ${r.nachname || ''}`.trim().toLocaleLowerCase('de-DE');
      const bookingNumber = String(r.buchungsnummer || '').toLocaleLowerCase('de-DE');
      const email = String(r.email || '').toLocaleLowerCase('de-DE');
      const phone = String(r.telefon || '').toLocaleLowerCase('de-DE');

      if (search && !fullName.includes(search) && !bookingNumber.includes(search) && !email.includes(search) && !phone.includes(search)) return false;

      if (statusFilter === 'offen' && !(r.zahlungsstatus === 'offen' && !isFreeBooking(r))) return false;
      if (statusFilter === 'bezahlt' && !(r.zahlungsstatus === 'bezahlt' && !isFreeBooking(r))) return false;
      if (statusFilter === 'kostenfrei' && !isFreeBooking(r)) return false;
      if (statusFilter === 'storniert' && r.zahlungsstatus !== 'storniert') return false;
      if (statusFilter === 'abgelaufen' && !(r.zahlungsstatus === 'abgelaufen' || deadline.state === 'overdue')) return false;
      if (statusFilter === 'heute' && deadline.state !== 'today') return false;

      if (paymentFilter !== 'alle' && r.zahlungsart !== paymentFilter) return false;
      if (areaFilter !== 'alle' && r.verkaufsbereich !== areaFilter) return false;
      if (cakeFilter === 'ja' && !r.kuchenspende) return false;
      if (cakeFilter === 'nein' && r.kuchenspende) return false;
      if (sourceFilter !== 'alle' && (r.buchungsquelle || 'online') !== sourceFilter) return false;

      return true;
    });
  }

  function renderBookings() {
    const filtered = getFilteredBookings();
    $('bookingResultCount').textContent = filtered.length === bookings.length
      ? `${bookings.length} Buchung${bookings.length === 1 ? '' : 'en'}`
      : `${filtered.length} von ${bookings.length} Buchungen`;

    const rows=$('bookingRows');
    if(!filtered.length){rows.innerHTML='<tr><td colspan="10">Keine passenden Buchungen vorhanden.</td></tr>';return;}
    rows.innerHTML=filtered.map(r=>{
      const [statusText,statusClass]=bookingStatusInfo(r);
      const deadline=deadlineInfo(r);
      const rowClass = r.zahlungsstatus==='storniert' || r.zahlungsstatus==='abgelaufen' ? 'muted-row' : deadline.state==='overdue' ? 'overdue-row' : deadline.state==='today' ? 'due-today-row' : '';
      const deadlineClass = deadline.state==='overdue' ? 'deadline-overdue' : deadline.state==='today' ? 'deadline-today' : '';
      const deadlineSub = deadline.text ? `<small class="deadline-note ${deadlineClass}">${escapeHtml(deadline.text)}</small>` : '';
      const sourceBadge = (r.buchungsquelle || 'online') === 'manuell' ? '<small class="manual-source-badge">Manuell</small>' : (r.buchungsquelle === 'warteliste' ? '<small class="manual-source-badge">Nachrücker</small>' : '');
      const discount = specialDiscountAmount(r), due = payableAmount(r);
      const amountDisplay = discount > 0 ? `${euro(due)}<small class="deadline-note">statt ${euro(r.preis)} · Rabatt ${euro(discount)}</small>` : euro(r.preis);
      return `<tr class="${rowClass}"><td><strong>${escapeHtml(r.buchungsnummer)}</strong>${sourceBadge}</td><td>${escapeHtml(`${r.vorname} ${r.nachname}`)}</td><td>${r.anzahl_tische}</td><td>${areaLabel(r.verkaufsbereich)}</td><td>${r.kuchenspende?'Ja':'Nein'}</td><td>${amountDisplay}</td><td>${isFreeBooking(r)?'Keine Zahlung':paymentLabel(r.zahlungsart)}</td><td>${isFreeBooking(r)?'—':paymentDeadlineDisplay(r)}${deadlineSub}</td><td><span class="badge status-${statusClass}">${statusText}</span></td><td><button class="table-button" type="button" data-booking-id="${r.id}" data-action="open-booking">Öffnen</button></td></tr>`;
    }).join('');
  }

  function csvCell(value) {
    const text = String(value ?? '').replace(/\r?\n/g, ' ');
    return `"${text.replaceAll('"','""')}"`;
  }

  function excelPhoneCell(value) {
    const phone = String(value ?? '').trim().replace(/[^0-9+()\-./ ]/g, '');
    if (!phone) return '';
    return `="${phone.replaceAll('"','""')}"`;
  }

  function resetBookingFilters() {
    $('bookingSearch').value = '';
    $('bookingFilter').value = 'alle';
    $('paymentFilter').value = 'alle';
    $('areaFilter').value = 'alle';
    $('cakeFilter').value = 'alle';
    $('sourceFilter').value = 'alle';
    renderBookings();
    $('bookingSearch').focus();
  }

  function exportFilteredBookings() {
    const rows = getFilteredBookings();
    if (!rows.length) {
      showError('dashboardError', 'Für die aktuelle Auswahl sind keine Buchungen zum Exportieren vorhanden.');
      return;
    }
    clearError('dashboardError');
    const header = ['Buchungsnummer','Quelle','Vorname','Nachname','E-Mail','Telefon','Tische','Bereich','Kuchen','Betrag vor Sonderrabatt EUR','Sonderrabatt EUR','Rabattgrund','Zahlbetrag EUR','Zahlungsart','Zahlungsstatus','Zahlungsfrist','Interne Notiz','Buchung eingegangen'];
    const lines = [header, ...rows.map(r => [
      r.buchungsnummer,
      bookingSourceLabel(r.buchungsquelle),
      r.vorname,
      r.nachname,
      r.email,
      excelPhoneCell(r.telefon),
      r.anzahl_tische,
      areaLabel(r.verkaufsbereich),
      r.kuchenspende ? 'Ja' : 'Nein',
      Number(r.preis || 0).toFixed(2).replace('.', ','),
      specialDiscountAmount(r).toFixed(2).replace('.', ','),
      r.sonderrabatt_grund || '',
      payableAmount(r).toFixed(2).replace('.', ','),
      isFreeBooking(r) ? 'Keine Zahlung erforderlich' : paymentLabel(r.zahlungsart),
      bookingStatusInfo(r)[0],
      r.ist_nachruecker && r.nachruecker_zahlungsfrist_at ? formatDateTime(r.nachruecker_zahlungsfrist_at) : (r.zahlungsfrist || ''),
      r.manuell_notiz || '',
      r.created_at ? formatDateTime(r.created_at) : ''
    ])].map(row => row.map(csvCell).join(';')).join('\r\n');

    const basar = basare.find(b => b.id === selectedBasarId);
    const safeName = String(basar?.name || 'basar').normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'basar';
    const date = new Date().toISOString().slice(0,10);
    const blob = new Blob(['\ufeff' + lines], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `buchungen-${safeName}-${date}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }


  function exportCakeDonors() {
    const rows = bookings.filter(r => r.kuchenspende === true && !['storniert','abgelaufen'].includes(r.zahlungsstatus));
    if (!rows.length) {
      showError('dashboardError', 'Für diesen Basar gibt es aktuell keine aktiven Buchungen mit Kuchenspende.');
      return;
    }
    clearError('dashboardError');

    // Bewusst kompakte Arbeitsliste für den Veranstaltungstag.
    // Die beiden letzten Spalten bleiben leer und können in Excel/LibreOffice
    // bzw. auf einem Ausdruck beim Eintreffen abgehakt werden.
    const header = [
      'Buchungsnummer','Vorname','Nachname','Telefon','E-Mail','Tische','Bereich',
      'Zahlungsstatus','Kuchen erhalten','Allergenformular erhalten'
    ];
    const lines = [header, ...rows
      .slice()
      .sort((a,b) => String(a.nachname||'').localeCompare(String(b.nachname||''), 'de') || String(a.vorname||'').localeCompare(String(b.vorname||''), 'de'))
      .map(r => [
        r.buchungsnummer,
        r.vorname,
        r.nachname,
        excelPhoneCell(r.telefon),
        r.email,
        r.anzahl_tische,
        areaLabel(r.verkaufsbereich),
        bookingStatusInfo(r)[0],
        '',
        ''
      ])
    ].map(row => row.map(csvCell).join(';')).join('\r\n');

    const basar = basare.find(b => b.id === selectedBasarId);
    const safeName = String(basar?.name || 'basar').normalize('NFKD').replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'basar';
    const date = new Date().toISOString().slice(0,10);
    const blob = new Blob(['\ufeff' + lines], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `kuchenspender-${safeName}-${date}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  function openBooking(id) {
    selectedBooking=bookings.find(b=>b.id===id)||null; if(!selectedBooking)return; const r=selectedBooking; const [status]=bookingStatusInfo(r); const deadline=deadlineInfo(r);
    $('bookingModalTitle').textContent=r.buchungsnummer;
    const address = [String(r.strasse||'').trim() + (r.hausnummer ? ` ${r.hausnummer}` : ''), [r.plz,r.ort].filter(Boolean).join(' ')].filter(x=>x.trim()).join(', ') || '—';
    const manual = (r.buchungsquelle || 'online') === 'manuell';
    const fromWaitlist = r.buchungsquelle === 'warteliste';
    const participantMail = manual && !r.email ? 'Keine E-Mail hinterlegt' : manual && r.email_status === 'pending' ? 'Nicht automatisch versendet' : r.email_status==='sent'?'Versendet':r.email_status==='error'?'Fehler':r.email_status==='sending'?'Wird gesendet':'Ausstehend';
    const discount = specialDiscountAmount(r), due = payableAmount(r);
    const reminderParts = [];
    if (r.zahlungserinnerung_auto_at) reminderParts.push(`1. automatisch nach 7 Tagen · ${formatDateTime(r.zahlungserinnerung_auto_at)}`);
    if (r.zahlungserinnerung_zweite_at) reminderParts.push(`2. automatisch vor Frist · ${formatDateTime(r.zahlungserinnerung_zweite_at)}`);
    if (r.zahlungserinnerung_manuell_at) reminderParts.push(`Manuell zuletzt · ${formatDateTime(r.zahlungserinnerung_manuell_at)}`);
    const reminderInfo = reminderParts.length
      ? `${reminderParts.join(' · ')}${Number(r.zahlungserinnerung_anzahl||0) > 1 ? ` · ${Number(r.zahlungserinnerung_anzahl)}× insgesamt` : ''}`
      : 'Noch keine Zahlungserinnerung versendet';
    $('bookingDetails').innerHTML=`<div class="detail-item"><span>Name</span><strong>${escapeHtml(`${r.vorname} ${r.nachname}`)}</strong></div><div class="detail-item"><span>Quelle</span><strong>${bookingSourceLabel(r.buchungsquelle)}</strong></div><div class="detail-item"><span>Bereich</span><strong>${areaLabel(r.verkaufsbereich)}</strong></div><div class="detail-item"><span>Tische</span><strong>${r.anzahl_tische}</strong></div><div class="detail-item"><span>Kuchen</span><strong>${r.kuchenspende?'Ja':'Nein'}</strong></div><div class="detail-item"><span>Betrag vor Sonderrabatt</span><strong>${euro(r.preis)}</strong></div>${discount>0?`<div class="detail-item"><span>Sonderrabatt</span><strong>− ${euro(discount)}</strong></div><div class="detail-item"><span>Rabattgrund</span><strong>${escapeHtml(r.sonderrabatt_grund||'Sonderrabatt')}</strong></div>`:''}<div class="detail-item"><span>Zu zahlen</span><strong>${euro(due)}</strong></div><div class="detail-item"><span>Zahlung</span><strong>${isFreeBooking(r)?'Keine Zahlung erforderlich':paymentLabel(r.zahlungsart)}</strong></div><div class="detail-item"><span>Status</span><strong>${status}</strong></div>${r.zahlungsstatus==='storniert'?`<div class="detail-item"><span>Vor Stornierung</span><strong>${r.status_vor_storno==='bezahlt'?'Bezahlt':r.status_vor_storno==='offen'?'Offen':'Nicht gespeichert'}</strong></div>`:''}<div class="detail-item"><span>Zahlungsfrist</span><strong>${isFreeBooking(r)?'Entfällt':`${escapeHtml(paymentDeadlineDisplay(r))}${deadline.text?` · ${escapeHtml(deadline.text)}`:''}`}</strong></div>${r.ist_nachruecker?`<div class="detail-item full"><span>Nachrücker</span><strong>Wartelistenplatz · individuelle Nachrück-Zahlungsfrist</strong></div>`:''}<div class="detail-item full"><span>Adresse</span><strong>${escapeHtml(address)}</strong></div><div class="detail-item"><span>E-Mail</span><strong>${escapeHtml(r.email||'—')}</strong></div><div class="detail-item"><span>Telefon</span><strong>${escapeHtml(r.telefon||'—')}</strong></div><div class="detail-item"><span>E-Mail an Teilnehmer</span><strong>${escapeHtml(participantMail)}${r.email_sent_at?` · ${formatDateTime(r.email_sent_at)}`:''}</strong></div><div class="detail-item"><span>E-Mail an Veranstalter</span><strong>${r.veranstalter_email_status==='sent'?'Versendet':r.veranstalter_email_status==='error'?'Fehler':r.veranstalter_email_status==='sending'?'Wird gesendet':fromWaitlist?'Nicht separat versendet':manual?'Nicht automatisch versendet':'Ausstehend'}${r.veranstalter_email_sent_at?` · ${formatDateTime(r.veranstalter_email_sent_at)}`:''}</strong></div>${r.sonderrabatt_geaendert_at?`<div class="detail-item full"><span>Sonderrabatt zuletzt geändert</span><strong>${formatDateTime(r.sonderrabatt_geaendert_at)}</strong></div>`:''}${r.zahlungsstatus==='offen'&&!isFreeBooking(r)?`<div class="detail-item full"><span>Zahlungserinnerung</span><strong>${escapeHtml(reminderInfo)}</strong>${r.zahlungserinnerung_last_error?`<br><small style="color:#a33">Letzter Fehler: ${escapeHtml(r.zahlungserinnerung_last_error)}</small>`:''}${r.zahlungserinnerung_zweite_last_error?`<br><small style="color:#a33">Fehler 2. Erinnerung: ${escapeHtml(r.zahlungserinnerung_zweite_last_error)}</small>`:''}</div>`:''}${manual&&r.manuell_notiz?`<div class="detail-item full"><span>Interne Notiz</span><strong>${escapeHtml(r.manuell_notiz)}</strong></div>`:''}<div class="detail-item full"><span>Buchung eingegangen</span><strong>${formatDateTime(r.created_at)}</strong></div>`;
    const sendButton = $('sendBookingEmailButton');
    const canSendParticipantEmail = !!String(r.email || '').trim();
    sendButton.classList.toggle('hidden', !canSendParticipantEmail);
    sendButton.textContent = r.email_status === 'sent' ? 'Bestätigung erneut senden' : 'Bestätigungs-E-Mail senden';
    const reminderButton = $('sendPaymentReminderButton');
    if (reminderButton) {
      const canRemind = r.zahlungsstatus === 'offen' && !isFreeBooking(r) && r.zahlungsart !== 'bar' && !!String(r.email || '').trim();
      reminderButton.classList.toggle('hidden', !canRemind);
      reminderButton.textContent = r.zahlungserinnerung_letzte_at ? 'Zahlungserinnerung erneut senden' : 'Zahlungserinnerung senden';
    }
    $('printCakeAllergenBookingButton').classList.toggle('hidden', !r.kuchenspende);
    $('editBookingDetailsButton').classList.toggle('hidden', ['storniert','abgelaufen'].includes(r.zahlungsstatus));
    $('editSpecialDiscountButton').classList.toggle('hidden', ['storniert','abgelaufen'].includes(r.zahlungsstatus));
    $('markPaidButton').classList.toggle('hidden', ['bezahlt','storniert'].includes(r.zahlungsstatus) || isFreeBooking(r));
    $('markOpenButton').classList.toggle('hidden', r.zahlungsstatus!=='bezahlt' || isFreeBooking(r));
    $('cancelBookingButton').classList.toggle('hidden', r.zahlungsstatus==='storniert');
    $('restoreCancelledButton')?.classList.toggle('hidden', r.zahlungsstatus!=='storniert');
    closeBookingEdit();
    closeSpecialDiscountEditor();
    $('bookingModal').classList.remove('hidden');
  }
  function closeBooking(){ $('bookingModal').classList.add('hidden'); closeBookingEdit(); closeSpecialDiscountEditor(); selectedBooking=null; }

  function bookingEditValues() {
    if (!selectedBooking) return null;
    const basar = basare.find(b=>b.id===selectedBooking.basar_id) || basare.find(b=>b.id===selectedBasarId);
    if (!basar) return null;
    const tables = Number($('bookingEditTables')?.value || selectedBooking.anzahl_tische || 1);
    const area = $('bookingEditArea')?.value || selectedBooking.verkaufsbereich || 'kinder';
    const cake = $('bookingEditCake')?.value === 'true';
    const base = Number(tables===1 ? basar.preis_1_tisch : tables===2 ? basar.preis_2_tische : basar.preis_3_tische || 0);
    const cakeDiscount = cake ? Math.max(0, Number(basar.kuchenrabatt || 0)) : 0;
    const regular = Math.max(0, base - cakeDiscount);
    const special = Math.min(Math.max(0, Number(selectedBooking.sonderrabatt_betrag || 0)), regular);
    const due = Math.max(0, regular - special);
    return { basar, tables, area, cake, base, cakeDiscount, regular, special, due };
  }

  function updateBookingEditPreview() {
    const values = bookingEditValues();
    if (!values || !$('bookingEditPreview')) return;
    $('bookingEditPreview').textContent = `Bereich: ${areaLabel(values.area)} · Grundpreis: ${euro(values.base)}${values.cake ? ` · Kuchenrabatt: − ${euro(values.cakeDiscount)}` : ''}${values.special > 0 ? ` · Sonderrabatt: − ${euro(values.special)}` : ''} · Neuer Zahlbetrag: ${euro(values.due)}`;
  }

  function populateBookingEditAreas(basar, currentArea) {
    const select = $('bookingEditArea');
    const hint = $('bookingEditAreaHint');
    if (!select || !basar) return;
    let options = [];
    if (basar.verkaufsbereiche === 'kinder') {
      options = [['kinder','Kinder']];
      if (hint) hint.textContent = 'Dieser Basar ist nur für Kinderartikel freigegeben.';
    } else if (basar.verkaufsbereiche === 'erwachsene') {
      options = [['erwachsene','Erwachsene']];
      if (hint) hint.textContent = 'Dieser Basar ist nur für Erwachsenenartikel freigegeben.';
    } else if (basar.kontingent_modus === 'getrennt') {
      options = [['kinder','Kinder'],['erwachsene','Erwachsene']];
      if (hint) hint.textContent = 'Bei getrennten Kontingenten muss die Buchung eindeutig Kinder oder Erwachsene zugeordnet sein.';
    } else {
      options = [['kinder','Kinder'],['erwachsene','Erwachsene'],['beide','Kinder & Erwachsene']];
      if (hint) hint.textContent = 'Gemeinsamer Tischpool: Kinder, Erwachsene oder Kinder & Erwachsene sind möglich.';
    }
    select.innerHTML = options.map(([value,label])=>`<option value="${value}">${label}</option>`).join('');
    const valid = options.some(([value])=>value===currentArea);
    select.value = valid ? currentArea : options[0][0];
  }

  function openBookingEdit() {
    if (!selectedBooking) return;
    clearError('bookingEditError');
    closeSpecialDiscountEditor();
    $('bookingEditTables').value = String(selectedBooking.anzahl_tische || 1);
    const basar = basare.find(b=>b.id===selectedBooking.basar_id) || basare.find(b=>b.id===selectedBasarId);
    populateBookingEditAreas(basar, selectedBooking.verkaufsbereich || 'kinder');
    $('bookingEditCake').value = String(!!selectedBooking.kuchenspende);
    $('bookingEditPanel').classList.remove('hidden');
    updateBookingEditPreview();
    setTimeout(()=>$('bookingEditTables').focus(),0);
  }

  function closeBookingEdit() {
    if (!$('bookingEditPanel')) return;
    $('bookingEditPanel').classList.add('hidden');
    clearError('bookingEditError');
  }

  async function saveBookingEdit() {
    if (!selectedBooking) return;
    clearError('bookingEditError');
    const values = bookingEditValues();
    if (!values) return showError('bookingEditError','Basardaten konnten nicht geladen werden.');
    if (![1,2,3].includes(values.tables)) return showError('bookingEditError','Bitte 1, 2 oder 3 Tische auswählen.');
    const oldDue = payableAmount(selectedBooking);
    const oldWasPaid = selectedBooking.zahlungsstatus === 'bezahlt' && !isFreeBooking(selectedBooking);
    const button = $('saveBookingEditButton');
    button.disabled = true; button.textContent = 'Wird gespeichert …';
    try {
      const { data, error } = await supabase.rpc('update_booking_reservation', {
        p_buchung_id: selectedBooking.id,
        p_anzahl_tische: values.tables,
        p_verkaufsbereich: values.area,
        p_kuchenspende: values.cake
      });
      if (error) throw error;
      const result = Array.isArray(data) ? data[0] : data;
      const bookingId = selectedBooking.id;
      await loadBookings(); await loadDashboardOverview();
      selectedBooking = bookings.find(b=>b.id===bookingId) || null;
      if (selectedBooking) openBooking(bookingId);
      const newDue = selectedBooking ? payableAmount(selectedBooking) : Number(result?.zahlbetrag ?? values.due);
      const changedAmount = Math.abs(newDue - oldDue) > 0.004;
      let msg = `Buchung geändert. Neuer Zahlbetrag: ${euro(newDue)}.`;
      if (oldWasPaid && changedAmount) msg += `\n\nAchtung: Die Buchung war bereits als bezahlt markiert. Bitte prüfe, ob eine Nachzahlung oder Rückzahlung nötig ist.`;
      if (selectedBooking?.email) msg += `\n\nDie bisherige Bestätigung ist durch die Änderung nicht mehr aktuell. Klicke jetzt auf „Bestätigungs-E-Mail senden“, um Vertrag und ggf. Kuchen-/Allergenformular aktualisiert zu verschicken.`;
      window.alert(msg);
    } catch (error) {
      console.error(error); showError('bookingEditError',humanizeError(error));
    } finally { button.disabled=false; button.textContent='Änderung speichern'; }
  }

  function updateSpecialDiscountPreview() {
    if (!selectedBooking || !$('specialDiscountPreview')) return;
    const price = Math.max(0, Number(selectedBooking.preis || 0));
    const raw = Number($('specialDiscountAmount').value || 0);
    const discount = Number.isFinite(raw) ? Math.max(0, Math.min(price, raw)) : 0;
    const due = Math.max(0, price - discount);
    $('specialDiscountPreview').textContent = `Betrag vor Sonderrabatt: ${euro(price)} · Sonderrabatt: ${euro(discount)} · Neuer Zahlbetrag: ${euro(due)}`;
  }

  function openSpecialDiscountEditor() {
    if (!selectedBooking) return;
    closeBookingEdit();
    clearError('specialDiscountError');
    $('specialDiscountAmount').max = Number(selectedBooking.preis || 0).toFixed(2);
    $('specialDiscountAmount').value = specialDiscountAmount(selectedBooking).toFixed(2);
    $('specialDiscountReason').value = selectedBooking.sonderrabatt_grund || '';
    $('specialDiscountPanel').classList.remove('hidden');
    updateSpecialDiscountPreview();
    setTimeout(()=>$('specialDiscountAmount').focus(),0);
  }

  function closeSpecialDiscountEditor() {
    if (!$('specialDiscountPanel')) return;
    $('specialDiscountPanel').classList.add('hidden');
    clearError('specialDiscountError');
  }

  function setFullSpecialDiscount() {
    if (!selectedBooking) return;
    $('specialDiscountAmount').value = Number(selectedBooking.preis || 0).toFixed(2);
    if (!$('specialDiscountReason').value.trim()) $('specialDiscountReason').value = 'Eigener Tisch';
    updateSpecialDiscountPreview();
  }

  async function saveSpecialDiscount() {
    if (!selectedBooking) return;
    clearError('specialDiscountError');
    const price = Math.max(0, Number(selectedBooking.preis || 0));
    const amount = Number($('specialDiscountAmount').value || 0);
    const reason = $('specialDiscountReason').value.trim();
    if (!Number.isFinite(amount) || amount < 0) return showError('specialDiscountError','Bitte einen gültigen Rabattbetrag eingeben.');
    if (amount > price + 0.001) return showError('specialDiscountError',`Der Sonderrabatt darf höchstens ${euro(price)} betragen.`);
    if (amount > 0 && !reason) return showError('specialDiscountError','Bitte einen Grund für den Sonderrabatt eintragen, z. B. „Familie“, „Freunde“ oder „Eigener Tisch“.');
    const button = $('saveSpecialDiscountButton'); button.disabled=true; button.textContent='Wird gespeichert …';
    try {
      const { error } = await supabase.rpc('set_booking_special_discount', {
        p_buchung_id: selectedBooking.id,
        p_betrag: amount,
        p_grund: reason || null
      });
      if (error) throw error;
      const bookingId = selectedBooking.id;
      await loadBookings(); await loadDashboardOverview();
      selectedBooking = bookings.find(b=>b.id===bookingId) || null;
      if (selectedBooking) openBooking(bookingId);
      const due = selectedBooking ? payableAmount(selectedBooking) : Math.max(0, price-amount);
      const resendHint = selectedBooking?.email_status === 'sent'
        ? '\n\nDer Kunde hat bereits eine Bestätigung erhalten. Falls nötig, klicke jetzt auf „Bestätigung erneut senden“, damit Vertrag und ggf. Allergenformular den neuen Betrag enthalten.'
        : '';
      window.alert(`Sonderrabatt gespeichert. Neuer Zahlbetrag: ${euro(due)}.${resendHint}`);
    } catch (error) {
      console.error(error); showError('specialDiscountError',humanizeError(error));
    } finally { button.disabled=false; button.textContent='Sonderrabatt speichern'; }
  }

  async function sendSelectedPaymentReminder() {
    if (!selectedBooking) return;
    if (selectedBooking.zahlungsstatus !== 'offen' || isFreeBooking(selectedBooking)) {
      return window.alert('Für diese Buchung ist keine offene Zahlung mehr vorhanden.');
    }
    if (selectedBooking.zahlungsart === 'bar') {
      return window.alert('Für Barzahlung vor Ort wird keine Zahlungserinnerung versendet.');
    }
    const email = String(selectedBooking.email || '').trim();
    if (!email) return window.alert('Für diese Buchung ist keine E-Mail-Adresse hinterlegt.');
    const already = !!selectedBooking.zahlungserinnerung_letzte_at;
    const question = already
      ? `Es wurde bereits eine Zahlungserinnerung versendet. Wirklich erneut an ${email} senden?`
      : `Zahlungserinnerung mit PayPal-/Überweisungsoptionen an ${email} senden?`;
    if (!window.confirm(question)) return;

    // WICHTIG: ID vor dem asynchronen Edge-Function-Aufruf sichern.
    // Während des Versands kann die Buchungsansicht geschlossen/neu aufgebaut werden
    // und selectedBooking dadurch null werden. Die gespeicherte ID bleibt stabil.
    const bookingId = Number(selectedBooking.id);
    if (!Number.isInteger(bookingId) || bookingId <= 0) {
      return window.alert('Die Buchungs-ID ist ungültig. Bitte die Buchungsliste aktualisieren und erneut versuchen.');
    }

    const button = $('sendPaymentReminderButton');
    const originalText = button?.textContent || 'Zahlungserinnerung senden';
    if (button) { button.disabled = true; button.textContent = 'Erinnerung wird versendet …'; }
    try {
      const { data, error } = await supabase.functions.invoke('send-payment-reminder', {
        body: { mode: 'manual', booking_id: bookingId }
      });
      if (error) throw new Error(error.message || 'Die Zahlungserinnerung konnte nicht versendet werden.');
      if (data?.error) throw new Error(data.error);
      await loadBookings();
      const refreshedBooking = bookings.find(b => Number(b.id) === bookingId) || null;
      if (refreshedBooking) {
        selectedBooking = refreshedBooking;
        openBooking(bookingId);
      }
      window.alert(`Zahlungserinnerung wurde an ${email} versendet.`);
    } catch (error) {
      console.error(error);
      window.alert(`Zahlungserinnerung konnte nicht versendet werden.\n\n${humanizeError(error)}`);
    } finally {
      if (button) { button.disabled = false; button.textContent = originalText; }
    }
  }

  async function sendSelectedBookingEmail() {
    if (!selectedBooking) return;
    const button = $('sendBookingEmailButton');
    const wasSent = selectedBooking.email_status === 'sent';
    if (wasSent && !window.confirm(`Die Bestätigung wurde bereits versendet. Wirklich erneut an ${selectedBooking.email} senden?`)) return;
    button.disabled = true;
    const originalText = button.textContent;
    button.textContent = 'E-Mail wird versendet …';
    try {
      await sendBookingConfirmationEmail(selectedBooking, { force: wasSent, showMessage:false });
      await loadBookings();
      const refreshed = bookings.find(b => b.id === selectedBooking?.id);
      if (refreshed) selectedBooking = refreshed;
      window.alert(`Die vollständige Bestätigungs-E-Mail wurde an ${selectedBooking?.email || ''} versendet.`);
      closeBooking();
    } catch (error) {
      console.error(error);
      window.alert(`Die E-Mail konnte nicht versendet werden.\n\n${humanizeError(error)}`);
    } finally {
      button.disabled = false;
      button.textContent = originalText;
    }
  }

  async function updateBookingStatus(status) {
    if(!selectedBooking)return;
    const label=status==='bezahlt'?'Zahlung als bezahlt markieren':status==='offen'?'Zahlung wieder öffnen':'Buchung stornieren';
    const extra=status==='storniert'?'\n\nDie reservierten Tische werden freigegeben. Eine versehentliche Stornierung kann später rückgängig gemacht werden, solange noch genügend passende Tische frei sind.':'';
    if(!window.confirm(`${label}?${extra}`))return;
    const { error }=await supabase.from('buchungen').update({zahlungsstatus:status}).eq('id',selectedBooking.id);
    if(error){showError('dashboardError',humanizeError(error));return;}
    closeBooking(); await loadBookings(); await loadDashboardOverview();
  }

  async function restoreCancelledBooking() {
    if(!selectedBooking || selectedBooking.zahlungsstatus!=='storniert') return;
    const bookingId=Number(selectedBooking.id);
    let fallback=String(selectedBooking.status_vor_storno||'').toLowerCase();
    if(!['offen','bezahlt'].includes(fallback)) {
      const answer=window.prompt('Für diese ältere Stornierung wurde der vorherige Zahlungsstatus noch nicht gespeichert.\n\nBitte eingeben: offen oder bezahlt', 'offen');
      if(answer===null) return;
      fallback=String(answer).trim().toLowerCase();
      if(!['offen','bezahlt'].includes(fallback)) return window.alert('Bitte nur „offen“ oder „bezahlt“ eingeben.');
    }
    const statusText=fallback==='bezahlt'?'Bezahlt':'Offen';
    if(!window.confirm(`Stornierung für ${selectedBooking.buchungsnummer} rückgängig machen?\n\nDie Buchung wird wieder auf „${statusText}“ gesetzt und die Tische werden erneut reserviert.\n\nFalls inzwischen nicht mehr genügend passende Tische frei sind, wird die Wiederherstellung automatisch blockiert.`)) return;
    try {
      const { data, error }=await supabase.rpc('restore_cancelled_booking', { p_buchung_id: bookingId, p_fallback_status: fallback });
      if(error) throw error;
      const result=Array.isArray(data)?data[0]:data;
      closeBooking();
      await loadBookings(); await loadDashboardOverview();
      window.alert(`Stornierung wurde rückgängig gemacht.\n\nStatus: ${result?.zahlungsstatus==='bezahlt'?'Bezahlt':'Offen'}\nDie Tische sind wieder reserviert.`);
    } catch(error) {
      console.error(error);
      window.alert(`Stornierung konnte nicht rückgängig gemacht werden.\n\n${humanizeError(error)}`);
      await loadBookings().catch(console.error);
    }
  }

  document.addEventListener('click', async e=>{ const b=e.target.closest('[data-action]'); if(!b)return; const a=b.dataset.action; if(a==='open-booking')openBooking(Number(b.dataset.bookingId)); else if(a==='close-booking')closeBooking(); else if(a==='send-booking-email')await sendSelectedBookingEmail(); else if(a==='send-payment-reminder')await sendSelectedPaymentReminder(); else if(a==='print-cake-allergen')printCakeAllergenForm(selectedBooking); else if(a==='edit-booking-details')openBookingEdit(); else if(a==='cancel-booking-edit')closeBookingEdit(); else if(a==='save-booking-edit')await saveBookingEdit(); else if(a==='edit-special-discount')openSpecialDiscountEditor(); else if(a==='cancel-special-discount')closeSpecialDiscountEditor(); else if(a==='full-special-discount')setFullSpecialDiscount(); else if(a==='save-special-discount')await saveSpecialDiscount(); else if(a==='mark-paid')await updateBookingStatus('bezahlt'); else if(a==='mark-open')await updateBookingStatus('offen'); else if(a==='cancel-booking')await updateBookingStatus('storniert'); else if(a==='restore-cancelled')await restoreCancelledBooking(); else if(a==='promote-waitlist')await promoteWaitlistEntry(Number(b.dataset.waitlistId)); else if(a==='remove-waitlist')await removeWaitlistEntry(Number(b.dataset.waitlistId)); }, true);
  document.addEventListener('click',e=>{if(e.target===$('bookingModal'))closeBooking(); if(e.target===$('manualBookingModal'))closeManualBooking();});
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){ closeBooking(); closeManualBooking(); }});

  function updateBasarCapacityFields() {
    const areas=$('basarBereiche').value;
    const both=areas==='beide';
    $('kontingentModusField').classList.toggle('hidden', !both);
    if (!both) $('kontingentModus').value='gemeinsam';
    const split=both && $('kontingentModus').value==='getrennt';
    $('basarTischeKinderField').classList.toggle('hidden', !split);
    $('basarTischeErwachseneField').classList.toggle('hidden', !split);
    $('basarTische').readOnly=split;
    $('basarTischeLabel').textContent=split ? 'Tische insgesamt (automatisch)' : areas==='kinder' ? 'Tische für Kinder' : areas==='erwachsene' ? 'Tische für Erwachsene' : 'Maximale Tischanzahl';
    $('basarTischeHint').textContent=split ? 'Gesamtzahl wird automatisch aus Kinder- und Erwachsenentischen berechnet.' : both ? 'Kinder und Erwachsene teilen sich diese Tischanzahl.' : 'Diese Tischanzahl steht nur für den ausgewählten Bereich zur Verfügung.';
    if (split) {
      const children=Math.max(0,Number($('basarTischeKinder').value)||0);
      const adults=Math.max(0,Number($('basarTischeErwachsene').value)||0);
      $('basarTische').value=children+adults || '';
    }
  }

  $('nachrueckerKurzfristigModus')?.addEventListener('change', updateNachrueckerRuleFields);

  function startNewBasar(){ clearError('basarError'); $('basarForm').reset(); $('basarId').value=''; $('basarFormTitle').textContent='Neuen Basar anlegen'; $('basarBereiche').value='beide'; $('kontingentModus').value='gemeinsam'; $('basarTische').value='50'; $('basarTischeKinder').value='30'; $('basarTischeErwachsene').value='20'; $('preis1Tisch').value='12.00'; $('preis2Tische').value='20.00'; $('preis3Tische').value='25.00'; $('kuchenrabatt').value='4.00'; $('zahlungsfristTage').value='14'; $('kurzfristigAbTage').value='14'; $('kurzfristigeZahlungsfristTage').value='3'; $('nachrueckerStandardStunden').value='48'; $('nachrueckerKurzfristigAbTage').value='2'; $('nachrueckerKurzfristigModus').value='feste_frist'; $('nachrueckerFixTageVorher').value='1'; $('nachrueckerFixUhrzeit').value='12:00'; $('nachrueckerKurzfristigStunden').value='12'; $('nachrueckerFallback').value='vor_ort'; $('stornofristTage').value='14'; $('kuchennachgebuehr').value='10.00'; $('uebertragungErlaubt').value='true'; $('basarAdresse').value=''; $('aufbauVon').value=''; $('aufbauBis').value=''; $('verkaufVon').value=''; $('verkaufBis').value=''; $('erlaubteWaren').value=''; $('kleiderstaenderErlaubt').value=''; $('zusatzplatzErlaubt').value=''; $('standregeln').value=''; $('zusatzregeln').value=''; $('basarAktiv').value='true'; $('basarPublished').checked=false; updateBasarCapacityFields(); updateNachrueckerRuleFields(); updatePublicationControls(); $('basarFormCard').classList.remove('hidden'); resetBasarFormDirty(); $('basarFormCard').scrollIntoView({behavior:'smooth',block:'start'}); }
  function editBasar(b){ clearError('basarError'); $('basarId').value=b.id; $('basarName').value=b.name||''; $('basarOrt').value=b.ort||''; $('basarPlz').value=b.plz||''; $('basarStadt').value=b.stadt||''; $('basarDatum').value=b.veranstaltungsdatum||''; $('basarBereiche').value=b.verkaufsbereiche||'beide'; $('kontingentModus').value=b.kontingent_modus||'gemeinsam'; $('basarTische').value=b.max_tische||''; $('basarTischeKinder').value=Number(b.max_tische_kinder||0) || ''; $('basarTischeErwachsene').value=Number(b.max_tische_erwachsene||0) || ''; $('preis1Tisch').value=Number(b.preis_1_tisch ?? 12).toFixed(2); $('preis2Tische').value=Number(b.preis_2_tische ?? 20).toFixed(2); $('preis3Tische').value=Number(b.preis_3_tische ?? 25).toFixed(2); $('kuchenrabatt').value=Number(b.kuchenrabatt ?? 4).toFixed(2); $('zahlungsfristTage').value=Number(b.zahlungsfrist_tage ?? 14); $('kurzfristigAbTage').value=Number(b.kurzfristig_ab_tage ?? 14); $('kurzfristigeZahlungsfristTage').value=Number(b.kurzfristige_zahlungsfrist_tage ?? 3); $('nachrueckerStandardStunden').value=Number(b.nachruecker_standard_stunden ?? 48); $('nachrueckerKurzfristigAbTage').value=Number(b.nachruecker_kurzfristig_ab_tage ?? 2); $('nachrueckerKurzfristigModus').value=b.nachruecker_kurzfristig_modus || 'feste_frist'; $('nachrueckerFixTageVorher').value=Number(b.nachruecker_feste_tage_vorher ?? 1); $('nachrueckerFixUhrzeit').value=String(b.nachruecker_feste_uhrzeit || '12:00').slice(0,5); $('nachrueckerKurzfristigStunden').value=Number(b.nachruecker_kurzfristig_stunden ?? 12); $('nachrueckerFallback').value=b.nachruecker_fallback || 'vor_ort'; $('stornofristTage').value=Number(b.stornofrist_tage ?? 14); $('kuchennachgebuehr').value=Number(b.kuchennachgebuehr ?? 10).toFixed(2); $('uebertragungErlaubt').value=String(b.uebertragung_erlaubt ?? true); $('basarAdresse').value=b.veranstaltungsadresse||''; $('aufbauVon').value=(b.aufbau_von||'').slice(0,5); $('aufbauBis').value=(b.aufbau_bis||'').slice(0,5); $('verkaufVon').value=(b.verkauf_von||'').slice(0,5); $('verkaufBis').value=(b.verkauf_bis||'').slice(0,5); $('erlaubteWaren').value=b.erlaubte_waren||''; $('kleiderstaenderErlaubt').value=b.kleiderstaender_erlaubt===true?'true':b.kleiderstaender_erlaubt===false?'false':''; $('zusatzplatzErlaubt').value=b.zusaetzlicher_platz_erlaubt===true?'true':b.zusaetzlicher_platz_erlaubt===false?'false':''; $('standregeln').value=b.standregeln||''; $('zusatzregeln').value=b.zusatzregeln || ''; $('basarAktiv').value=String(!!b.aktiv); $('basarPublished').checked=!!b.veroeffentlicht; updateBasarCapacityFields(); updateNachrueckerRuleFields(); updatePublicationControls(); $('basarFormTitle').textContent='Basar bearbeiten'; $('basarFormCard').classList.remove('hidden'); resetBasarFormDirty(); $('basarFormCard').scrollIntoView({behavior:'smooth',block:'start'}); }

  async function saveBasar(event) {
    event.preventDefault(); clearError('basarError'); const id=$('basarId').value?Number($('basarId').value):null;
    const areas=$('basarBereiche').value;
    const split=areas==='beide' && $('kontingentModus').value==='getrennt';
    const childrenTables=split?Number($('basarTischeKinder').value):null;
    const adultsTables=split?Number($('basarTischeErwachsene').value):null;
    const totalTables=split?(childrenTables+adultsTables):Number($('basarTische').value);
    const payload={name:$('basarName').value.trim(),ort:$('basarOrt').value.trim()||null,plz:$('basarPlz').value.trim()||null,stadt:$('basarStadt').value.trim()||null,veranstaltungsdatum:$('basarDatum').value,max_tische:totalTables,verkaufsbereiche:areas,kontingent_modus:split?'getrennt':'gemeinsam',max_tische_kinder:split?childrenTables:null,max_tische_erwachsene:split?adultsTables:null,preis_1_tisch:Number($('preis1Tisch').value),preis_2_tische:Number($('preis2Tische').value),preis_3_tische:Number($('preis3Tische').value),kuchenrabatt:Number($('kuchenrabatt').value),zahlungsfrist_tage:Number($('zahlungsfristTage').value),kurzfristig_ab_tage:Number($('kurzfristigAbTage').value),kurzfristige_zahlungsfrist_tage:Number($('kurzfristigeZahlungsfristTage').value),nachruecker_standard_stunden:Number($('nachrueckerStandardStunden').value),nachruecker_kurzfristig_ab_tage:Number($('nachrueckerKurzfristigAbTage').value),nachruecker_kurzfristig_modus:$('nachrueckerKurzfristigModus').value,nachruecker_feste_tage_vorher:Number($('nachrueckerFixTageVorher').value),nachruecker_feste_uhrzeit:$('nachrueckerFixUhrzeit').value,nachruecker_kurzfristig_stunden:Number($('nachrueckerKurzfristigStunden').value),nachruecker_fallback:$('nachrueckerFallback').value,stornofrist_tage:Number($('stornofristTage').value),kuchennachgebuehr:Number($('kuchennachgebuehr').value),uebertragung_erlaubt:$('uebertragungErlaubt').value==='true',veranstaltungsadresse:$('basarAdresse').value.trim()||null,aufbau_von:$('aufbauVon').value||null,aufbau_bis:$('aufbauBis').value||null,verkauf_von:$('verkaufVon').value||null,verkauf_bis:$('verkaufBis').value||null,erlaubte_waren:$('erlaubteWaren').value.trim()||null,kleiderstaender_erlaubt:$('kleiderstaenderErlaubt').value===''?null:$('kleiderstaenderErlaubt').value==='true',zusaetzlicher_platz_erlaubt:$('zusatzplatzErlaubt').value===''?null:$('zusatzplatzErlaubt').value==='true',standregeln:$('standregeln').value.trim()||null,zusatzregeln:$('zusatzregeln').value.trim()||null,aktiv:$('basarAktiv').value==='true',veroeffentlicht:$('basarPublished').checked,veranstalter_id:currentUser.id};
    if(!payload.name||!payload.veranstaltungsdatum||!Number.isInteger(payload.max_tische)||payload.max_tische<1)return showError('basarError','Bitte Name, Datum und eine gültige Tischanzahl ausfüllen.');
    if(split && (!Number.isInteger(childrenTables)||childrenTables<1||!Number.isInteger(adultsTables)||adultsTables<1))return showError('basarError','Bitte für Kinder und Erwachsene jeweils mindestens 1 Tisch festlegen.');
    if([payload.preis_1_tisch,payload.preis_2_tische,payload.preis_3_tische,payload.kuchenrabatt,payload.kuchennachgebuehr].some(v=>!Number.isFinite(v)||v<0))return showError('basarError','Bitte gültige Preise und Gebühren eingeben.');
    if([payload.zahlungsfrist_tage,payload.kurzfristig_ab_tage,payload.kurzfristige_zahlungsfrist_tage,payload.stornofrist_tage].some(v=>!Number.isInteger(v)||v<0||v>365))return showError('basarError','Bitte gültige Fristen zwischen 0 und 365 Tagen eingeben.');
    if(!Number.isInteger(payload.nachruecker_standard_stunden)||payload.nachruecker_standard_stunden<1||payload.nachruecker_standard_stunden>336)return showError('basarError','Die normale Nachrückfrist muss zwischen 1 und 336 Stunden liegen.');
    if(!Number.isInteger(payload.nachruecker_kurzfristig_ab_tage)||payload.nachruecker_kurzfristig_ab_tage<0||payload.nachruecker_kurzfristig_ab_tage>30)return showError('basarError','Die kurzfristige Nachrückregel muss zwischen 0 und 30 Tagen liegen.');
    if(!['feste_frist','stunden','vor_ort'].includes(payload.nachruecker_kurzfristig_modus))return showError('basarError','Bitte eine gültige kurzfristige Nachrückregel auswählen.');
    if(payload.nachruecker_kurzfristig_modus==='feste_frist' && (!Number.isInteger(payload.nachruecker_feste_tage_vorher)||payload.nachruecker_feste_tage_vorher<0||payload.nachruecker_feste_tage_vorher>30||!/^\d{2}:\d{2}$/.test(payload.nachruecker_feste_uhrzeit)))return showError('basarError','Bitte die feste Nachrückfrist vollständig angeben.');
    if(payload.nachruecker_kurzfristig_modus==='stunden' && (!Number.isInteger(payload.nachruecker_kurzfristig_stunden)||payload.nachruecker_kurzfristig_stunden<1||payload.nachruecker_kurzfristig_stunden>168))return showError('basarError','Die kurzfristige Zahlungszeit muss zwischen 1 und 168 Stunden liegen.');
    const btn=$('saveBasarButton');btn.disabled=true;btn.textContent='Standort wird ermittelt …';
    try {
      const existing=id?basare.find(b=>Number(b.id)===Number(id)):null;
      const locationChanged=!existing || String(existing.plz||'')!==String(payload.plz||'') || String(existing.stadt||'')!==String(payload.stadt||'');
      if (locationChanged || !hasValidCoordinates(existing)) {
        const coords=await geocodeBasarLocation(payload.plz,payload.stadt);
        payload.latitude=coords?.latitude ?? null;
        payload.longitude=coords?.longitude ?? null;
      }
      btn.textContent='Speichert …';
      if(id){const {error}=await supabase.from('basare').update(payload).eq('id',id).eq('veranstalter_id',currentUser.id);if(error)throw error;selectedBasarId=id;}
      else{const {data,error}=await supabase.from('basare').insert(payload).select('id').single();if(error)throw error;selectedBasarId=data.id;}
      resetBasarFormDirty(); $('basarFormCard').classList.add('hidden'); await loadBasare(); $('onboardingBanner').classList.add('hidden');
      if ((payload.plz || payload.stadt) && !hasValidCoordinates(payload) && (locationChanged || !existing)) {
        showError('basarError','Basar wurde gespeichert, aber der Standort konnte nicht automatisch für die Umkreissuche ermittelt werden. Bitte PLZ und Stadt prüfen und erneut speichern.');
      }
    } catch(e){console.error(e);showError('basarError',humanizeError(e));}
    finally{btn.disabled=false;btn.textContent='Basar speichern';}
  }

  function feedbackBasarHasEnded(basar) {
    if (!basar?.veranstaltungsdatum) return false;
    const time = String(basar.verkauf_bis || '23:59').slice(0,5);
    const end = new Date(`${basar.veranstaltungsdatum}T${time}:00`);
    return Number.isFinite(end.getTime()) && Date.now() >= end.getTime();
  }

  function feedbackDefaultIntro() {
    return 'Vielen Dank, dass du bei unserem Basar dabei warst. Wir freuen uns über dein ehrliches Feedback und möchten damit den nächsten Basar noch besser machen.';
  }

  function feedbackRenderQuestionControls() {
    const box = $('feedbackStandardQuestions');
    if (!box || box.dataset.ready === '1') return;
    box.innerHTML = FEEDBACK_STANDARD_QUESTIONS.map(q => `<label class="feedback-question-toggle"><input id="feedbackQ_${escapeHtml(q.id)}" type="checkbox" checked/><span>${escapeHtml(q.label)}</span></label>`).join('');
    box.dataset.ready='1';
  }

  function feedbackQuestionsFromForm() {
    const questions = FEEDBACK_STANDARD_QUESTIONS.map(q => ({...q, enabled: !!$(`feedbackQ_${q.id}`)?.checked}));
    [1,2,3].forEach(i => {
      const label = String($(`feedbackCustom${i}`)?.value || '').trim();
      if (label) questions.push({id:`custom${i}`,type:'text',label,enabled:true,custom:true});
    });
    return questions.filter(q=>q.enabled);
  }

  function feedbackApplySurveyToForm(survey) {
    feedbackRenderQuestionControls();
    const questions = Array.isArray(survey?.fragen) ? survey.fragen : FEEDBACK_STANDARD_QUESTIONS.map(q=>({...q,enabled:true}));
    $('feedbackIntro').value = survey?.einleitung || feedbackDefaultIntro();
    $('feedbackAnonymous').checked = survey?.anonym !== false;
    $('feedbackReminderEnabled').checked = survey?.erinnerung_aktiv !== false;
    $('feedbackReminderDays').value = Number(survey?.erinnerung_nach_tagen || 3);
    const byId = new Map(questions.map(q=>[q.id,q]));
    FEEDBACK_STANDARD_QUESTIONS.forEach(q=>{ const el=$(`feedbackQ_${q.id}`); if(el) el.checked = byId.get(q.id)?.enabled !== false && byId.has(q.id); });
    [1,2,3].forEach(i=>{ const q=questions.find(x=>x.id===`custom${i}`); if($(`feedbackCustom${i}`)) $(`feedbackCustom${i}`).value=q?.label || ''; });
    const locked = !!survey && survey.status !== 'entwurf';
    const editor = $('feedbackEditor');
    editor?.classList.toggle('feedback-locked',locked);
    editor?.querySelectorAll('textarea,input').forEach(el=>{ el.disabled=locked; });
    $('saveFeedbackSurveyButton').disabled=locked;
    $('saveFeedbackSurveyButton').textContent=locked?'Umfrage bereits versendet':'Umfrage speichern';
    $('sendFeedbackInvitationsButton').textContent=locked?'Noch nicht angeschriebene Teilnehmer senden':'Umfrage an Teilnehmer senden';
    $('sendFeedbackReminderButton').disabled=!locked || !survey?.erinnerung_aktiv;
  }

  function feedbackRenderResults() {
    const state=feedbackState || {};
    const survey=state.survey;
    const stats=state.stats || {};
    const responses=Array.isArray(state.responses)?state.responses:[];
    $('feedbackInvitedCount').textContent=Number(stats.invited||0);
    $('feedbackSentCount').textContent=Number(stats.sent||0);
    $('feedbackAnsweredCount').textContent=Number(stats.answered||0);
    const sent=Number(stats.sent||0), answered=Number(stats.answered||0);
    $('feedbackResponseRate').textContent=sent?`${Math.round(answered/sent*100)} %`:'0 %';
    const questions=Array.isArray(survey?.fragen)?survey.fragen:[];
    const summary=[];
    for (const q of questions) {
      if (q.type==='rating') {
        const vals=responses.map(r=>Number(r?.answers?.[q.id])).filter(v=>v>=1&&v<=5);
        if(vals.length) summary.push(`<tr><th>${escapeHtml(q.label)}</th><td><strong>${(vals.reduce((a,b)=>a+b,0)/vals.length).toFixed(1).replace('.',',')} / 5</strong> <span class="hint">(${vals.length} Antworten)</span></td></tr>`);
      } else if(q.type==='choice') {
        const counts={}; responses.forEach(r=>{const v=String(r?.answers?.[q.id]||'').trim();if(v)counts[v]=(counts[v]||0)+1;});
        const parts=(q.options||['Ja','Vielleicht','Nein']).map(o=>`${escapeHtml(o)}: ${counts[o]||0}`).join(' · ');
        if(Object.keys(counts).length) summary.push(`<tr><th>${escapeHtml(q.label)}</th><td>${parts}</td></tr>`);
      }
    }
    $('feedbackSummary').innerHTML=summary.length?`<div class="table-wrap"><table class="feedback-summary-table"><tbody>${summary.join('')}</tbody></table></div>`:'';
    const results=$('feedbackResults');
    if(!responses.length){results.innerHTML='<div class="empty-state">Noch keine Antworten vorhanden.</div>';return;}
    results.innerHTML=responses.map((r,index)=>{
      const who=r.participant?.name ? `${escapeHtml(r.participant.name)}${r.participant.booking_number?` · ${escapeHtml(r.participant.booking_number)}`:''}` : `Anonyme Antwort ${responses.length-index}`;
      const answerRows=questions.map(q=>{
        const value=r?.answers?.[q.id]; if(value===undefined||value===null||String(value).trim()==='')return '';
        const shown=q.type==='rating'?`${escapeHtml(value)} / 5`:escapeHtml(value);
        return `<div style="margin-top:8px"><strong>${escapeHtml(q.label)}</strong><p>${shown}</p></div>`;
      }).join('');
      return `<article class="feedback-result-card"><div><strong>${who}</strong><span class="hint"> · ${escapeHtml(formatDateTime(r.submitted_at))}</span></div>${answerRows}</article>`;
    }).join('');
  }

  async function loadFeedback() {
    const basar=basare.find(b=>Number(b.id)===Number(selectedBasarId));
    const card=$('feedbackCard'), nav=$('feedbackNavLink');
    if(!basar || !feedbackBasarHasEnded(basar)){
      feedbackState=null; card?.classList.add('hidden'); nav?.classList.add('hidden'); return;
    }
    card?.classList.remove('hidden'); nav?.classList.remove('hidden');
    clearError('feedbackError'); $('feedbackSuccess')?.classList.add('hidden'); $('feedbackSaveStatus')?.classList.add('hidden');
    const {data,error}=await supabase.rpc('get_feedback_admin',{p_basar_id:selectedBasarId});
    if(error){showError('feedbackError',humanizeError(error));return;}
    feedbackState=data || {survey:null,stats:{},responses:[]};
    feedbackApplySurveyToForm(feedbackState.survey);
    feedbackRenderResults();
    const s=feedbackState.survey;
    $('feedbackAvailabilityText').textContent=s?.status==='versendet'
      ? `Umfrage versendet${s.versendet_at?` am ${formatDateTime(s.versendet_at)}`:''}. Die Konfiguration ist jetzt festgeschrieben.`
      : 'Der Basar ist beendet. Du kannst die Umfrage jetzt vorbereiten und anschließend an gültige Teilnehmer senden.';
    $('feedbackSendHint').textContent=!s
      ? 'Versendet wird nur an gültige Buchungen mit E-Mail-Adresse. Stornierte und abgelaufene Buchungen werden ausgeschlossen.'
      : s.erinnerung_aktiv
        ? `Erinnerung: einmalig nach ${Number(s.erinnerung_nach_tagen||3)} Tagen an Teilnehmer ohne Antwort. Du kannst fällige Erinnerungen über den Button versenden.`
        : 'Es ist keine Feedback-Erinnerung aktiviert.';
  }

  async function saveFeedbackSurvey(showMessage=true) {
    clearError('feedbackError'); $('feedbackSuccess')?.classList.add('hidden'); $('feedbackSaveStatus')?.classList.add('hidden');
    const intro=String($('feedbackIntro').value||'').trim();
    const questions=feedbackQuestionsFromForm();
    if(intro.length<10) return showError('feedbackError','Bitte einen etwas ausführlicheren Einleitungstext eingeben.');
    if(!questions.length) return showError('feedbackError','Bitte mindestens eine Frage aktivieren.');
    const days=Number($('feedbackReminderDays').value||3);
    const {data,error}=await supabase.rpc('save_feedback_survey',{
      p_basar_id:selectedBasarId,p_einleitung:intro,p_anonym:$('feedbackAnonymous').checked,p_fragen:questions,
      p_erinnerung_aktiv:$('feedbackReminderEnabled').checked,p_erinnerung_nach_tagen:days
    });
    if(error){showError('feedbackError',humanizeError(error));return null;}
    await loadFeedback();
    if(showMessage){
      const status=$('feedbackSaveStatus');
      if(status){ status.textContent='Gespeichert ✓'; status.classList.remove('hidden'); }
    }
    return data;
  }

  async function feedbackFunctionErrorMessage(error) {
    let message = error?.message || String(error || 'Unbekannter Fehler.');
    const response = error?.context;
    if (response && typeof response.clone === 'function') {
      try {
        const copy = response.clone();
        const payload = await copy.json();
        if (payload?.error) message = payload.error;
        else if (payload?.message) message = payload.message;
      } catch {
        try {
          const copy = response.clone();
          const text = await copy.text();
          if (text) message = text;
        } catch { /* keine lesbare Response */ }
      }
    }
    return humanizeError({message});
  }

  async function invokeFeedbackFunction(mode) {
    const { data: { session }, error: sessionError } = await supabase.auth.getSession();
    if (sessionError || !session?.access_token) throw new Error('Deine Anmeldung ist abgelaufen. Bitte melde dich erneut an.');
    const { data, error } = await supabase.functions.invoke('send-feedback-survey', {
      body: { mode, basar_id: selectedBasarId },
      headers: { Authorization: `Bearer ${session.access_token}` }
    });
    if (error) throw new Error(await feedbackFunctionErrorMessage(error));
    if (data?.error) throw new Error(data.error);
    return data || {};
  }

  async function sendFeedbackInvitations() {
    clearError('feedbackError');
    if(!feedbackState?.survey){const saved=await saveFeedbackSurvey(false);if(!saved)return;}
    if(!window.confirm('Feedback-Umfrage jetzt an alle gültigen Teilnehmer mit E-Mail-Adresse senden?\n\nStornierte und abgelaufene Buchungen werden nicht angeschrieben.'))return;
    const button=$('sendFeedbackInvitationsButton'); const old=button.textContent; button.disabled=true;button.textContent='Einladungen werden versendet …';
    try{
      const data=await invokeFeedbackFunction('send_all');
      window.alert(`Feedback-Versand abgeschlossen.\n\nNeu versendet: ${data.sent||0}\nBereits versendet: ${data.skipped||0}\nOhne E-Mail: ${data.no_email||0}\nFehler: ${data.errors||0}`);
      await loadFeedback();
    }catch(error){console.error(error);showError('feedbackError',humanizeError(error));}
    finally{button.disabled=false;button.textContent=feedbackState?.survey?.status==='versendet'?'Noch nicht angeschriebene Teilnehmer senden':old;}
  }

  async function sendFeedbackReminder() {
    clearError('feedbackError');
    if(!feedbackState?.survey?.erinnerung_aktiv)return;
    if(!window.confirm('Jetzt alle fälligen einmaligen Erinnerungen senden? Es werden nur Teilnehmer ohne Antwort angeschrieben, deren Erinnerungsfrist erreicht ist.'))return;
    const button=$('sendFeedbackReminderButton');const old=button.textContent;button.disabled=true;button.textContent='Erinnerungen werden versendet …';
    try{
      const data=await invokeFeedbackFunction('remind_due');
      window.alert(`Erinnerungen abgeschlossen.\n\nVersendet: ${data.sent||0}\nNoch nicht fällig / bereits erledigt: ${data.skipped||0}\nFehler: ${data.errors||0}`);
      await loadFeedback();
    }catch(error){console.error(error);showError('feedbackError',humanizeError(error));}
    finally{button.disabled=false;button.textContent=old;}
  }

  function exportFeedbackCsv() {
    const survey=feedbackState?.survey, responses=feedbackState?.responses||[];
    if(!survey||!responses.length)return window.alert('Es sind noch keine Feedback-Antworten vorhanden.');
    const questions=Array.isArray(survey.fragen)?survey.fragen:[];
    const headers=['Eingang']; if(!survey.anonym)headers.push('Name','Buchungsnummer'); headers.push(...questions.map(q=>q.label));
    const esc=v=>`"${String(v??'').replaceAll('"','""')}"`;
    const rows=[headers.map(esc).join(';')];
    responses.forEach(r=>{const row=[formatDateTime(r.submitted_at)];if(!survey.anonym)row.push(r.participant?.name||'',r.participant?.booking_number||'');questions.forEach(q=>row.push(r?.answers?.[q.id]??''));rows.push(row.map(esc).join(';'));});
    const blob=new Blob(['\ufeff'+rows.join('\r\n')],{type:'text/csv;charset=utf-8'});const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=`feedback-${selectedBasarId}.csv`;document.body.appendChild(a);a.click();a.remove();URL.revokeObjectURL(url);
  }

  async function loadPlatformAdminState() {
    isPlatformAdmin = false; platformAccounts = [];
    try {
      const { data, error } = await supabase.rpc('is_platform_admin');
      if (!error && (data === true || data?.is_platform_admin === true)) isPlatformAdmin = true;
    } catch (e) { console.warn('Plattformadmin-Prüfung nicht verfügbar.', e); }
    $('platformNavLink').classList.toggle('hidden', !isPlatformAdmin);
    $('platformAdminCard').classList.toggle('hidden', !isPlatformAdmin);
    $('deleteCurrentBasarButton').classList.toggle('hidden', !isPlatformAdmin);
    if (isPlatformAdmin) await loadPlatformAccounts();
  }

  async function loadPlatformAccounts() {
    if (!isPlatformAdmin) return;
    clearError('platformError');
    const { data, error } = await supabase.rpc('platform_review_queue');
    if (error) { showError('platformError', humanizeError(error)); return; }
    platformAccounts = data || [];
    renderPlatformAccounts();
  }

  function platformStatusLabel(status) {
    if (status === 'freigegeben') return 'Freigegeben';
    if (status === 'gesperrt') return 'Gesperrt';
    return 'Ausstehend';
  }

  function renderPlatformAccounts() {
    if (!isPlatformAdmin) return;
    const pending = platformAccounts.filter(r=>r.freigabestatus==='ausstehend').length;
    const approved = platformAccounts.filter(r=>r.freigabestatus==='freigegeben').length;
    const blocked = platformAccounts.filter(r=>r.freigabestatus==='gesperrt').length;
    $('platformPendingCount').textContent=pending; $('platformApprovedCount').textContent=approved; $('platformBlockedCount').textContent=blocked;
    const filter=$('platformStatusFilter').value;
    const rows=platformAccounts.filter(r=>filter==='alle'||r.freigabestatus===filter);
    const el=$('platformReviewList');
    if(!rows.length){el.innerHTML='<div class="empty-state">Für diesen Filter gibt es keine Veranstalter.</div>';return;}
    el.innerHTML=rows.map(r=>{
      const basarItems=Array.isArray(r.basare)?r.basare:[];
      const basarHtml=basarItems.length?`<div class="platform-basar-list">${basarItems.map(b=>`<div class="platform-basar-row"><div><strong>${escapeHtml(b.name||'Basar')}</strong><span>${escapeHtml(formatDate(b.veranstaltungsdatum))}${b.stadt?' · '+escapeHtml(b.stadt):''} · ${b.aktiv?'aktiv':'inaktiv'}${b.veroeffentlicht?' · Veröffentlichung an':' · Entwurf'}</span></div><button class="platform-basar-delete" type="button" data-platform-action="delete-basar" data-basar-id="${Number(b.id)}" data-basar-name="${escapeHtml(b.name||'Basar')}">Löschen</button></div>`).join('')}</div>`:'<div class="platform-no-basar">Noch kein Basar angelegt.</div>';
      const payment=[]; if(r.ueberweisung_aktiv)payment.push('Überweisung'); if(r.paypal_link_aktiv)payment.push('PayPal-Link');
      return `<article class="platform-review-item status-${escapeHtml(r.freigabestatus)}" data-platform-user="${escapeHtml(r.user_id)}"><div class="platform-review-main"><div class="platform-review-title"><div><strong>${escapeHtml(r.name||'Ohne Namen')}</strong><span>${escapeHtml(r.email||'')} · ${escapeHtml(r.plz||'')} ${escapeHtml(r.ort||'')}</span></div><span class="status-chip ${r.freigabestatus==='freigegeben'?'active':r.freigabestatus==='gesperrt'?'blocked':'pending'}">${platformStatusLabel(r.freigabestatus)}</span></div><div class="platform-review-meta"><span>Registriert: ${formatDateTime(r.created_at)}</span><span>${Number(r.basare_count||0)} Basar${Number(r.basare_count||0)===1?'':'e'}</span><span>Zahlung: ${escapeHtml(payment.join(', ')||'noch nicht vollständig')}</span></div>${r.sperrgrund?`<div class="platform-block-reason"><strong>Sperrgrund:</strong> ${escapeHtml(r.sperrgrund)}</div>`:''}${basarHtml}</div><div class="platform-review-actions">${r.freigabestatus!=='freigegeben'?`<button class="primary inline-button" type="button" data-platform-action="approve" data-user-id="${escapeHtml(r.user_id)}">Freigeben</button>`:''}${r.freigabestatus!=='ausstehend'?`<button class="secondary" type="button" data-platform-action="pending" data-user-id="${escapeHtml(r.user_id)}">Auf Prüfung setzen</button>`:''}${r.freigabestatus!=='gesperrt'?`<button class="danger" type="button" data-platform-action="block" data-user-id="${escapeHtml(r.user_id)}">Sperren</button>`:''}</div></article>`;
    }).join('');
  }

  async function changePlatformStatus(userId, status) {
    if (!isPlatformAdmin) return;
    let reason = null;
    if (status === 'gesperrt') {
      reason = window.prompt('Grund für die Sperrung (wird dem Veranstalter angezeigt):', '')?.trim() || null;
      if (!reason) return;
    }
    const label = status==='freigegeben'?'Veranstalter freigeben':status==='ausstehend'?'Veranstalter wieder auf Prüfung setzen':'Veranstalter sperren';
    if (!window.confirm(`${label}?`)) return;
    clearError('platformError');
    const { error } = await supabase.rpc('platform_set_veranstalter_status', { p_user_id: userId, p_status: status, p_reason: reason });
    if (error) { showError('platformError', humanizeError(error)); return; }
    await loadPlatformAccounts();
    if (currentUser?.id === userId) { profileExists = await loadProfile(); renderAccountStatus(); await loadBasare(); }
  }


  async function deleteBasarAsPlatformAdmin(basarId, basarName = 'Basar') {
    if (!isPlatformAdmin || !basarId) return;
    const first = window.confirm(`„${basarName}“ wirklich endgültig löschen?\n\nDabei werden auch alle zugehörigen Buchungen dauerhaft gelöscht. Diese Aktion kann nicht rückgängig gemacht werden.`);
    if (!first) return;
    const typed = window.prompt(`Sicherheitsabfrage: Bitte den Basarnamen exakt eingeben:\n${basarName}`, '');
    if (typed === null) return;
    if (typed.trim() !== String(basarName).trim()) {
      window.alert('Der eingegebene Basarname stimmt nicht überein. Der Basar wurde nicht gelöscht.');
      return;
    }
    clearError('platformError');
    const { data, error } = await supabase.rpc('platform_delete_basar', { p_basar_id: Number(basarId) });
    if (error) { showError('platformError', humanizeError(error)); return; }
    const result = Array.isArray(data) ? data[0] : data;
    const deletedBookings = Number(result?.bookings_deleted ?? 0);
    window.alert(`Basar „${basarName}“ wurde endgültig gelöscht.${deletedBookings ? `\n${deletedBookings} zugehörige Buchung${deletedBookings === 1 ? '' : 'en'} wurde${deletedBookings === 1 ? '' : 'n'} ebenfalls gelöscht.` : ''}`);
    if (Number(selectedBasarId) === Number(basarId)) {
      selectedBasarId = null; selectedBooking = null; bookings = [];
      closeBooking(); clearSelectedBasar();
    }
    await loadPlatformAccounts();
    if (profileExists) await loadBasare();
  }

  async function deleteCurrentBasar() {
    if (!isPlatformAdmin || !selectedBasarId) return;
    const basar = basare.find(b => Number(b.id) === Number(selectedBasarId));
    if (!basar) return;
    await deleteBasarAsPlatformAdmin(basar.id, basar.name || 'Basar');
  }

  async function showDashboard() {
    const { data:{user}, error }=await supabase.auth.getUser();
    if(error||!user) throw error||new Error('Nicht angemeldet');

    // Supabase meldet neben SIGNED_IN auch TOKEN_REFRESHED und INITIAL_SESSION.
    // Wenn der gleiche Benutzer bereits im Dashboard ist, darf dadurch der
    // geöffnete Bearbeitungsdialog nicht neu aufgebaut werden.
    if (currentUser?.id === user.id && !$('dashboard').classList.contains('hidden')) return;

    currentUser=user;
    $('loginCard').classList.add('hidden'); $('dashboard').classList.remove('hidden'); $('topLogoutButton').classList.remove('hidden'); $('adminNav').classList.remove('hidden');
    profileExists = await loadProfile();
    selectedBasarId = null; basare = []; bookings = []; allBookings = [];
    applyDashboardMode();
    renderAccountStatus();
    if (profileExists) await loadBasare();
    await loadPlatformAdminState();
  }
  async function logout(){await supabase.auth.signOut();currentUser=null;profileExists=false;onboardingMode=false;isPlatformAdmin=false;platformAccounts=[];selectedBasarId=null;basare=[];bookings=[];allBookings=[];feedbackState=null;profileSnapshot=null;$('dashboard').classList.add('hidden');$('loginCard').classList.remove('hidden');$('topLogoutButton').classList.add('hidden');$('adminNav').classList.add('hidden');$('platformNavLink').classList.add('hidden');$('platformAdminCard').classList.add('hidden');$('deleteCurrentBasarButton').classList.add('hidden');$('accountStatusBanner').classList.add('hidden');$('loginForm').reset();$('registerForm').reset();setAuthMode('login');}

  $('loginForm').addEventListener('submit',async e=>{e.preventDefault();clearError('loginError');$('loginButton').disabled=true;$('loginButton').textContent='Anmeldung läuft …';const {error}=await supabase.auth.signInWithPassword({email:$('loginEmail').value.trim(),password:$('loginPassword').value});$('loginButton').disabled=false;$('loginButton').textContent='Anmelden';if(error)return showError('loginError','Anmeldung fehlgeschlagen. Bitte E-Mail-Adresse, Passwort und ggf. die E-Mail-Bestätigung prüfen.');try{await showDashboard();}catch(err){console.error(err);showError('loginError',humanizeError(err));}});

  $('registerForm').addEventListener('submit', async e => {
    e.preventDefault(); clearError('registerError'); $('registerSuccess').classList.add('hidden');
    const email = $('registerEmail').value.trim();
    const password = $('registerPassword').value;
    const repeat = $('registerPasswordRepeat').value;
    if (password.length < 8) return showError('registerError', 'Das Passwort muss mindestens 8 Zeichen lang sein.');
    if (password !== repeat) return showError('registerError', 'Die beiden Passwörter stimmen nicht überein.');
    const button = $('registerButton'); button.disabled = true; button.textContent = 'Konto wird erstellt …';
    try {
      const redirectTo = `${window.location.origin}${window.location.pathname}?v=292&onboarding=1`;
      const { data, error } = await supabase.auth.signUp({ email, password, options: { emailRedirectTo: redirectTo } });
      if (error) throw error;
      if (data.session) {
        await showDashboard();
      } else {
        $('registerSuccess').textContent = 'Konto angelegt. Bitte öffne jetzt die Bestätigungs-E-Mail und bestätige deine Adresse. Danach kannst du dein Veranstalterprofil und deinen ersten Basar vorbereiten. Die öffentliche Veröffentlichung wird anschließend vom Plattformbetreiber freigegeben.';
        $('registerSuccess').classList.remove('hidden');
        $('registerPassword').value = ''; $('registerPasswordRepeat').value = '';
      }
    } catch (error) {
      console.error(error);
      const msg = /signups.*disabled/i.test(error?.message || '') ? 'Registrierung ist in Supabase noch deaktiviert. Aktiviere sie erst nach dem V21-Deployment.' : humanizeError(error);
      showError('registerError', msg);
    } finally { button.disabled = false; button.textContent = 'Konto erstellen'; }
  });
  $('showLoginButton').addEventListener('click',()=>setAuthMode('login')); $('showRegisterButton').addEventListener('click',()=>setAuthMode('register'));
  $('basarBereiche').addEventListener('change',updateBasarCapacityFields); $('kontingentModus').addEventListener('change',updateBasarCapacityFields); $('basarTischeKinder').addEventListener('input',updateBasarCapacityFields); $('basarTischeErwachsene').addEventListener('input',updateBasarCapacityFields);
  $('profileForm').addEventListener('submit',saveProfile); $('topLogoutButton').addEventListener('click',async()=>{ if(isBasarEditorOpen() && !confirmDiscardBasarChanges()) return; resetBasarFormDirty(); await logout(); });
  $('newBasarButton').addEventListener('click',()=>{ if(isBasarEditorOpen() && !confirmDiscardBasarChanges()) return; startNewBasar(); });
  $('cancelBasarButton').addEventListener('click',()=>{ if(!confirmDiscardBasarChanges()) return; resetBasarFormDirty(); $('basarFormCard').classList.add('hidden'); });
  $('basarForm').addEventListener('submit',saveBasar);
  $('basarForm').addEventListener('input',markBasarFormDirty);
  $('basarForm').addEventListener('change',markBasarFormDirty);
  window.addEventListener('beforeunload',e=>{ if(!basarFormDirty) return; e.preventDefault(); e.returnValue=''; });
  $('printBlankFormButton').addEventListener('click',printBlankBookingForm); $('printCakeAllergenFormButton').addEventListener('click',()=>printCakeAllergenForm(null)); $('deleteCurrentBasarButton').addEventListener('click',deleteCurrentBasar); $('editCurrentButton').addEventListener('click',()=>{const b=basare.find(x=>x.id===selectedBasarId);if(b)editBasar(b);}); $('refreshButton').addEventListener('click',()=>loadBasare().catch(e=>showError('dashboardError',humanizeError(e)))); $('refreshBookingsButton').addEventListener('click',()=>loadBookings().catch(e=>showError('dashboardError',humanizeError(e)))); $('refreshWaitlistButton')?.addEventListener('click',()=>loadBookings().catch(e=>showError('dashboardError',humanizeError(e)))); $('bookingFilter').addEventListener('change',renderBookings); $('paymentFilter').addEventListener('change',renderBookings); $('areaFilter').addEventListener('change',renderBookings); $('cakeFilter').addEventListener('change',renderBookings); $('sourceFilter').addEventListener('change',renderBookings); $('bookingSearch').addEventListener('input',renderBookings); $('resetBookingFiltersButton').addEventListener('click',resetBookingFilters); $('exportBookingsButton').addEventListener('click',exportFilteredBookings); $('exportCakeDonorsButton').addEventListener('click',exportCakeDonors);
  $('openManualBookingButton').addEventListener('click',openManualBooking); $('closeManualBookingModal').addEventListener('click',closeManualBooking); $('cancelManualBookingButton').addEventListener('click',closeManualBooking); $('manualBookingForm').addEventListener('submit',saveManualBooking); ['manualTables','manualArea','manualCake'].forEach(id=>$(id).addEventListener('change',updateManualBookingSummary));
  $('bookingEditTables').addEventListener('change',updateBookingEditPreview);
  $('bookingEditArea').addEventListener('change',updateBookingEditPreview);
  $('bookingEditCake').addEventListener('change',updateBookingEditPreview);
  $('specialDiscountAmount').addEventListener('input',updateSpecialDiscountPreview);
  feedbackRenderQuestionControls();
  $('saveFeedbackSurveyButton')?.addEventListener('click',()=>saveFeedbackSurvey(true));
  $('sendFeedbackInvitationsButton')?.addEventListener('click',sendFeedbackInvitations);
  $('sendFeedbackReminderButton')?.addEventListener('click',sendFeedbackReminder);
  $('exportFeedbackCsvButton')?.addEventListener('click',exportFeedbackCsv);
  $('refreshFeedbackButton')?.addEventListener('click',()=>loadFeedback().catch(e=>showError('feedbackError',humanizeError(e))));
  $('platformStatusFilter').addEventListener('change',renderPlatformAccounts); $('refreshPlatformButton').addEventListener('click',()=>loadPlatformAccounts().catch(e=>showError('platformError',humanizeError(e))));
  document.addEventListener('click', async e=>{ const btn=e.target.closest('[data-platform-action]'); if(!btn)return; const action=btn.dataset.platformAction; if(action==='delete-basar'){ await deleteBasarAsPlatformAdmin(Number(btn.dataset.basarId), btn.dataset.basarName || 'Basar'); return; } const status=action==='approve'?'freigegeben':action==='block'?'gesperrt':'ausstehend'; await changePlatformStatus(btn.dataset.userId,status); });
  supabase.auth.onAuthStateChange((event,session)=>{
    if (event === 'SIGNED_IN' && session && !currentUser) {
      setTimeout(()=>{ if(!currentUser) showDashboard().catch(console.error); },0);
    }
    // TOKEN_REFRESHED und INITIAL_SESSION werden bewusst ignoriert.
    // Sie dürfen ein geöffnetes Formular mit ungespeicherten Änderungen nicht zurücksetzen.
  });
  (async()=>{try{const {data:{session}}=await supabase.auth.getSession();if(session)await showDashboard();}catch(e){console.error(e);showError('loginError','Die Anmeldung konnte nicht geprüft werden.');}})();
})();
