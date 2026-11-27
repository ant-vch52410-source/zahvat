// Обмен через Google Диск и один сценарий телефона (задача 36.3).
// Группы CSV, повтор точного файла, запуск Финансов и автономная работа (задачи 7, 36.2).
// Шесть разделов и структурированный обмен с Органайзером (задача 7).
// «Захват» — экран и действия (задачи 1, 2, 3, 4, 5): ввод, метки-иконки, расход кнопками, последние записи,
// все записи с поиском и правкой, загрузка счетов и статей, выгрузка CSV, резервная копия, чек по QR-коду.

import * as db from './db.js';
import {
  toCsv, selectForExport, mergeEntries, formatTime, formatShort, formatLocal,
  fileStamp, isSameDay, appendPhrase, normalizeForSearch, applyTag, splitTag,
  parseLists, typeAmount, formatAmount, financeText, DEFAULT_LISTS,
  RECEIPT_TAG, parseReceiptQr, receiptLabel, exportGroupKey, makeExportBatch, mergeExportBatches,
} from './core.js';
import {PhonePlan} from './plan.js';
import {DriveExchange} from './sync.js';
import {adjustedBalances,isLocked,isFinancial,isPurchaseFact} from './sync-core.js';
import {RegularOperations} from './regular.js';
import { Dictation } from './speech.js';
import { CaptureForm, SECTIONS, recordKind, recordText } from './capture.js';

/** Версия программы — показывается в меню; поднимается вместе с VERSION в sw.js. */
const APP_VERSION = '9.6.0';
const $ = (id) => document.getElementById(id);
const ui = {
  text: $('text'), interim: $('interim'), mic: $('btnMic'), save: $('btnSave'), clear: $('btnClear'), status: $('status'),
  tags: $('tags'),
  amount: $('amount'), accounts: $('accounts'), cats: $('cats'), pad: $('pad'),
  recent: $('recent'), homeView: $('homeView'), allView: $('allView'), btnBack: $('btnBack'),
  search: $('search'), feedTitle: $('feedTitle'), feed: $('feed'),
  btnMenu: $('btnMenu'), menu: $('menu'), menuInfo: $('menuInfo'), listsInfo: $('listsInfo'),
  toast: $('toast'), toastText: $('toastText'), toastAction: $('toastAction'),
  dlg: $('exportDlg'), form: $('exportForm'), periodBox: $('periodBox'), exportCount: $('exportCount'),
  file: $('fileRestore'), fileLists: $('fileLists'),
  btnScan: $('btnScan'), scanDlg: $('scanDlg'), scanVideo: $('scanVideo'), scanHint: $('scanHint'),
  scanCanvas: $('scanCanvas'), scanFrame: $('scanFrame'),
  btnScanPhoto: $('btnScanPhoto'), btnScanClose: $('btnScanClose'), filePhoto: $('filePhoto'),
  btnScanGallery: $('btnScanGallery'), fileGallery: $('fileGallery'),
};

const DRAFT_KEY = 'zahvat.draft';       // черновик (текст, метка, сумма, статья) — в localStorage: пишется мгновенно
const DRAFTS_KEY = 'zahvat.sectionDrafts';
let draftBank = {}, activeDraftSlot = 'finance';
let exportBatches = [], exportBusy = false, repeatingBatch = null, offlineReady = false;
const ACCOUNT_KEY = 'zahvat.account';   // последний выбранный счёт — остаётся выбранным после сохранения
const FIN_TAG = 'Финансы';
const NOTE_TAG = 'Заметка';             // запись без выбранной метки
// Метки, которые узнаются в ленте: нынешние и старые (до задачи 3 были «Идея» и «Задача»)
const KNOWN_TAGS = ['Финансы', 'Идеи', 'Мысли', 'Заметка', 'Идея', 'Задача', 'Время', 'Работа', RECEIPT_TAG];

const drive=new DriveExchange(refreshDrive);
const phonePlan=new PhonePlan(drive,()=>entries,{options:purchaseOptions,create:savePlanPurchase,record:savePlanFact});
let entries = [];          // все записи в памяти (их немного, так проще и быстрее)
let draftVoice = false;    // в текущем тексте есть надиктованное → источник 'voice'
let editingId = null;      // какую запись сейчас правим (в «Все записи»)
let voiceBase = '';        // текст поля на момент начала сессии распознавания
let speechError = '';      // последнее сообщение об ошибке голоса
let selectedTag = null;    // выбранная метка («Финансы», «Идеи», «Мысли») или null
const TAGS = [...ui.tags.querySelectorAll('.tag')].map(b => b.dataset.tag);

// Расход кнопками
let lists = { ...DEFAULT_LISTS, loadedAt: null };   // счета и статьи (из файла модуля Финансов)
let amount = '';           // набранная сумма как строка: «800», «12500,5»
let account = 'Виза';        // выбранный счёт
let cat = null;            // выбранная статья или null
let preferences = {theme:'system',start:'capture',account:''};
const captureForm = new CaptureForm(() => { saveDraftSoon(); updateSaveButton(); });
captureForm.saveReferences = value => db.setSetting('captureLocalRefs',value);
captureForm.onCategory = name => { cat=name; renderFin(); saveDraftSoon(); };
captureForm.beforeMode = () => { if(captureForm.planned)saveDraftNow(); };
captureForm.onMode = () => {
  if(captureForm.planned)loadSectionDraft(null,true,false,captureForm.mode);
  else{cat=null;$('catSearch').value='';renderFin();}
};
captureForm.beforePlan = () => saveDraftNow();
captureForm.afterPlan = mode => loadSectionDraft(null,captureForm.planned,false,captureForm.planned?mode:undefined);
const regular = new RegularOperations({
  load:()=>db.getSetting('regularOperations'),save:rows=>db.setSetting('regularOperations',rows),
  options:mode=>({accounts:availableAccounts(),articles:articlesFor(mode)}),
  apply:applyRegular,changed:renderFin
});


const ICON_VOICE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" class="fill"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const ICON_TEXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="12" rx="2"/><path d="M7 10h.01M11 10h.01M15 10h.01M7 14h10"/></svg>';

// ---------------- Голос ----------------

const dictation = new Dictation({
  onSessionStart: () => { voiceBase = ui.text.value; },
  onFinal: (phrase) => {
    ui.text.value = appendPhrase(voiceBase, phrase);
    draftVoice = true;
    ui.text.scrollTop = ui.text.scrollHeight;
    saveDraftSoon();
    updateSaveButton();
  },
  onInterim: (t) => { ui.interim.textContent = t; updateSaveButton(); },
  onState: (on) => {
    ui.mic.classList.toggle('recording', on);
    ui.mic.setAttribute('aria-pressed', String(on));
    ui.mic.setAttribute('aria-label', on ? 'Остановить диктовку' : 'Начать диктовку');
    if (on) { speechError = ''; }
    updateStatus();
  },
  onError: (msg) => { speechError = msg; updateStatus(); },
});

/** Строка состояния под кнопками: только ошибка голоса или отсутствие сети (подсказок нет). */
function updateStatus() {
  let msg = speechError;
  if (!msg && !navigator.onLine) msg = 'Нет сети: голосовой ввод Chrome не работает, текст сохраняется как обычно.';
  ui.status.textContent = msg;
  ui.status.classList.toggle('box', !!msg);
}

// ---------------- Метки ----------------

/** Выбрать метку (null — без метки). Уход с «Финансов» стирает набранную сумму и статью. */
function setTag(tag) {
  if(tag===FIN_TAG)tag=null;
  if(tag==='Идеи')tag='Идея';if(tag==='Мысли')tag='Заметка';
  selectedTag=tag&&TAGS.includes(tag)?tag:null;
  ui.btnScan.hidden=!!selectedTag;
  for(const b of ui.tags.querySelectorAll('.tag'))b.setAttribute('aria-pressed',String((b.dataset.tag||null)===selectedTag));
  captureForm.setTag(selectedTag);renderFin();
}

// ---------------- Расход кнопками ----------------

/** Нарисовать сумму, кнопки счетов и статей (первые 2 и 9 из файла — сколько влезает на экран). */
function renderFin() {
  renderDriveBalance();
  ui.amount.textContent = formatAmount(amount);
  ui.amount.classList.toggle('empty', !amount);
  const accs = availableAccounts();
  if (!accs.includes(account)) account = accs.find(n=>n.toLocaleLowerCase()==='виза') || accs[0] || null;
  ui.accounts.replaceChildren(...accs.map(name=>new Option(name,name)));
  ui.accounts.value=account||'';
  captureForm.lists=lists;
  regular.shortcuts(ui.cats,captureForm.mode);
  if(document.activeElement!==$('catSearch'))$('catSearch').value=cat||'';
  updateSaveButton();
}

function availableAccounts() {
  return captureForm.catalog.accounts?.map(row=>row.name)||lists.accounts;
}
function defaultAccount(){
  const names=availableAccounts();
  return names.includes(preferences.account)?preferences.account:names.find(name=>name.toLocaleLowerCase()==='виза')||names[0]||'';
}
function applyTheme(){
  if(preferences.theme==='light'||preferences.theme==='dark')document.documentElement.dataset.theme=preferences.theme;
  else delete document.documentElement.dataset.theme;
}
async function restorePhoneSettings(){
  const local=await db.getSetting('captureLocalRefs');
  if(local&&Array.isArray(local.folders)&&Array.isArray(local.projects)){
    const clean=rows=>rows.filter(row=>typeof row?.id==='string'&&row.id.startsWith('local-')&&typeof row.name==='string'&&row.name.trim());
    captureForm.local={folders:clean(local.folders),projects:clean(local.projects)};
  }
  preferences={...preferences,...await db.getSetting('phonePreferences')};
  applyTheme();
  await regular.restore();
}
function openSettings(){
  const dialog=$('settingsDialog'),form=$('settingsForm');
  const {theme,start,account:choice}=form.elements;
  theme.value=preferences.theme;start.value=preferences.start;
  choice.replaceChildren(new Option('Выбирать автоматически',''),...availableAccounts().map(name=>new Option(name,name)));
  choice.value=availableAccounts().includes(preferences.account)?preferences.account:'';
  form.onsubmit=async event=>{
    event.preventDefault();
    const next={theme:theme.value,start:start.value,account:choice.value};
    try{await db.setSetting('phonePreferences',next);}
    catch(error){showToast('Ошибка: '+error.message);return;}
    preferences=next;applyTheme();
    account=defaultAccount();renderFin();saveDraftSoon();dialog.close();
  };
  dialog.showModal();
}
function articlesFor(mode) {
  return captureForm.catalog.articles?.filter(row=>row.mode===mode).map(row=>row.name)
    || (mode==='income'?['Зарплата','Доп.заработок','Проценты','Прочее']:lists.cats);
}
function applyRegular(row) {
  if(!availableAccounts().includes(row.account)||!articlesFor(row.mode).includes(row.article)){
    showToast('Проверьте счёт и статью в шаблоне операции.');return;
  }
  if(captureForm.mode!==row.mode&&captureForm.planned){
    saveDraftNow();loadSectionDraft(null,true,false,row.mode);
  }
  captureForm.mode=row.mode;
  ui.text.value=row.title;amount=String(row.amount/100).replace('.',',');cat=row.article;account=row.account;
  captureForm.render();renderFin();saveDraftSoon();
}

/** Сумма набрана и больше нуля — запись будет расходом. */
function hasAmount() {
  return parseFloat(amount.replace(',', '.')) > 0;
}

function pressKey(key) {
  amount = typeAmount(amount, key);
  renderFin();
  saveDraftSoon();
}

/** Загрузить счета и статьи из txt, выгруженного модулем Финансов. */
async function loadLists(file) {
  const text=await file.text();
  if(text.trim().startsWith('{')){
    const data=JSON.parse(text);
    if(data.app==='zahvat-drive'){await drive.connect(data);showToast('Google Диск подключён.');return;}
    if(data.app==='zahvat-receipt'&&data.v===1&&Array.isArray(data.records)){
      const byId=new Map(data.records.filter(r=>r&&typeof r.id==='string').map(r=>[r.id,r]));
      const changed=entries.map(e=>{const r=byId.get(e.id);if(!r||!['received','waiting','rejected'].includes(r.status)||!e.exportedAt)return e;
        if(r.revision!==e.updatedAt)return e;
        return {...e,delivery:r.status,deliveryError:r.error||''};});
      await db.putEntries(changed);entries=changed;render();await phonePlan.refresh();showToast('Результаты приёма обновлены.');return;
    }
    if(data.app!=='zahvat-catalog'||data.v!==1||!Array.isArray(data.accounts)||!Array.isArray(data.articles))throw new Error('Неизвестный файл справочников.');
    const listKeys=['accounts','articles','clients','projects','folders','activities','workClients'];
    for(const k of listKeys)if(data[k]!==undefined&&(!Array.isArray(data[k])||data[k].some(r=>!r||typeof r.name!=='string'||!r.name.trim())))throw new Error('Повреждён справочник: '+k);
    if(data.articles.some(r=>!['expense','income'].includes(r.mode)))throw new Error('Неверный вид статьи.');
    captureForm.readFields();captureForm.catalog=data;
    await db.setSetting('captureCatalog',data);
    lists={accounts:data.accounts.map(r=>r.name),cats:data.articles.filter(a=>a.mode==='expense').map(a=>a.name),loadedAt:Date.now()};
    await db.setSetting('finLists',lists);cat=null;captureForm.render();renderFin();saveDraftSoon();showToast('Справочники Органайзера загружены.');return;
  }
  const parsed = parseLists(text);
  if (parsed.error) { showToast(parsed.error); return; }
  lists = { accounts: parsed.accounts, cats: parsed.cats, loadedAt: Date.now() };
  await db.setSetting('finLists', lists);
  if (cat && !lists.cats.includes(cat)) cat = null;
  captureForm.lists=lists;captureForm.render();renderFin();showToast(`Загружено: счетов ${lists.accounts.length}, статей ${lists.cats.length}`);
}

// ---------------- Черновик ----------------

let draftTimer = 0;
function saveDraftSoon() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 300);
}
/** Черновики разделены: запуск обычных Финансов не превращает план в фактический расход. */
function draftSlot(tag, planned = false, mode = captureForm.mode) {
  return tag || (planned ? (mode==='income'?'finance-plan-income':'finance-plan') : 'finance');
}
function saveDraftNow() {
  clearTimeout(draftTimer);
  try {
    const capture=captureForm.snapshot();
    const defaults={day:isoDate(new Date()),priority:'normal'};
    const hasFields=Object.entries(capture.values).some(([key,value])=>value&&value!==defaults[key]);
    if (ui.text.value || amount || cat || structuredEditing || hasFields) {
      draftBank[activeDraftSlot]={text:ui.text.value,voice:draftVoice,tag:selectedTag,amount,cat,account,capture,editing:structuredEditing?.id||null};
    } else delete draftBank[activeDraftSlot];
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(draftBank));
    localStorage.removeItem(DRAFT_KEY);
  } catch { /* основной список хранится отдельно в IndexedDB */ }
}
/** Восстановить только выбранный черновик, остальные остаются на телефоне. */
function loadSectionDraft(tag, planned = false, startup = false, mode) {
  activeDraftSlot=draftSlot(tag,planned,mode);
  const d=draftBank[activeDraftSlot];
  ui.text.value=d?.text||'';draftVoice=!!d?.voice;amount=d?.amount||'';cat=d?.cat||null;account=d?.account||defaultAccount();
  pendingStructuredId=d?.editing||null;
  structuredEditing=entries.find(e=>e.id===pendingStructuredId&&!e.exportedAt)||null;
  setTag(tag);
  captureForm.restore({...d?.capture,tag:tag||'',planned,mode:mode||d?.capture?.mode,date:startup?new Date().toLocaleDateString('ru-RU'):d?.capture?.date});
  if(startup){captureForm.planned=false;captureForm.mode=d?.capture?.mode||'expense';captureForm.render();}
  renderFin();updateSaveButton();
}
function changeSection(tag) { saveDraftNow();loadSectionDraft(tag,false); }
function restoreDraft() {
  try {
    const bank=JSON.parse(localStorage.getItem(DRAFTS_KEY)||'{}');
    if(bank&&typeof bank==='object'&&!Array.isArray(bank))draftBank=bank;
    const old=JSON.parse(localStorage.getItem(DRAFT_KEY)||'null');
    if(old&&typeof old==='object'){
      const slot=draftSlot(old.capture?.tag||old.tag,old.capture?.planned===true,old.capture?.mode||'expense');
      if(!draftBank[slot])draftBank[slot]=old;
      // Сначала надёжно сохраняем миграцию; прежний ключ уберётся при следующем сохранении.
      localStorage.setItem(DRAFTS_KEY,JSON.stringify(draftBank));
    }
  } catch { /* повреждённый черновик не мешает открыть список записей */ }
  loadSectionDraft(null,false,true);
}

// ---------------- Сохранение и «Стереть» ----------------

function updateSaveButton() {
  ui.save.disabled = !(ui.text.value.trim() || ui.interim.textContent.trim() || hasAmount());
}

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  // запасной вариант для старых браузеров
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = crypto.getRandomValues(new Uint8Array(1))[0] & 15;
    return (c === 'x' ? r : (r & 3) | 8).toString(16);
  });
}

/** Всё, что набрано сейчас, — чтобы вернуть после ошибки записи или «Стереть». */
function snapshot() {
  return { text: ui.text.value, voice: draftVoice, tag: selectedTag, amount, cat, account, capture: captureForm.snapshot(), editingRecord: structuredEditing };
}
function restore(s) {
  ui.text.value = s.text;
  draftVoice = s.voice;
  setTag(s.tag);
  structuredEditing=s.editingRecord||null;account=s.account||account;captureForm.restore(s.capture);activeDraftSlot=draftSlot(selectedTag,captureForm.planned);amount = s.amount; cat = s.cat;   // после setTag: он стирает сумму, пока метка не «Финансы»
  renderFin();
  saveDraftNow();
}
function resetInput() {
  ui.text.value='';draftVoice=false;amount='';cat=null;account=defaultAccount();captureForm.reset();renderFin();
}

let structuredEditing=null,pendingStructuredId=null;
async function saveEntry() {
  if (dictation.recording || ui.interim.textContent) {
    // Dictation сам объединяет окончательный и предварительный текст без повторов.
    dictation.finish();
  }
  const raw=ui.text.value.trim();
  const before=snapshot();let payload;
  try {payload=captureForm.payload(raw,amount,account,cat);captureForm.error('');}
  catch(error){captureForm.error(error.message);return;}
  const text=recordText(payload),now=Date.now();
  const original=structuredEditing;
  if(original&&hasPendingPurchaseFact(original)){showToast('Расход по этой покупке ждёт ПК.');return;}
  const entry={id:original?.id||newId(),ts:original?.ts||now,createdAt:original?.createdAt||now,updatedAt:now,text,payload,source:draftVoice?'voice':'text',exportedAt:null};
  structuredEditing=null;
  // Поле сбрасываем сразу: если начать следующую запись, пока идёт запись в базу, она не пропадёт
  resetInput();
  try {
    await db.saveCapture(entry);
  } catch (err) {
    if (ui.text.value) before.text = before.text + '\n' + ui.text.value;
    restore(before);
    showToast('Не удалось сохранить: ' + (err && err.message || err) + '. Текст остался в поле.');
    return;
  }
  saveDraftNow();   // черновик стираем только после удачной записи
  structuredEditing=null;entries=entries.filter(e=>e.id!==entry.id);entries.push(entry);
  render();
  await phonePlan.refresh();showToast('Сохранено');drive.schedule(true);
}

/** Общие справочники покупки; счёт оплаты сохраняется, финансирование — общая подушка (36.3). */
function purchaseOptions(){
  const accounts=captureForm.catalog.accounts?.filter(a=>a.currency==='RUB').map(a=>a.name)||lists.accounts;
  return {account:accounts.includes(account)?account:accounts.includes('Виза')?'Виза':accounts[0],
    articles:captureForm.catalog.articles?.filter(a=>a.mode==='expense').map(a=>a.name)||lists.cats};
}
/** Создать запись ровно один раз; покупка и очистка её черновика фиксируются вместе (36.3). */
async function savePlanPurchase(payload){
  const now=Date.now(),entry={id:newId(),ts:now,createdAt:now,updatedAt:now,text:recordText(payload),payload,source:'text',exportedAt:null};
  await db.putState([entry],{phonePurchaseDraft:null});entries.push(entry);render();drive.schedule(true);
  return entry;
}

/** Расход хранится отдельной записью с неизменяемой ссылкой на покупку до квитанции ПК. */
async function savePlanFact(payload,purchase){
  const now=Date.now(),entry={id:newId(),ts:now,createdAt:now,updatedAt:now,text:recordText(payload),payload,source:'text',exportedAt:null};
  await db.savePurchaseFact(entry,purchase);
  entries.push(entry);
  render();drive.schedule(true);
  showToast((payload.mode==='income'?'Доход':'Расход')+' сохранён на телефоне · ждёт ПК');
}

function hasPendingPurchaseFact(entry){
  return entry.payload?.planned===true&&entries.some(fact=>isPurchaseFact(fact)&&
    fact.payload.purchase?.captureId===entry.id&&fact.payload.purchase.captureRevision===entry.updatedAt&&
    !['received','rejected'].includes(fact.delivery));
}

/** «Стереть»: очистить поле, сумму, статью и метку; можно вернуть из сообщения. */
function clearInput() {
  dictation.cancel();
  ui.interim.textContent = '';
  const before = snapshot();structuredEditing=null;
  if (!before.text && !before.tag && !before.amount && !before.cat) return;
  resetInput();
  saveDraftNow();
  showToast('Стёрто', 'Вернуть', () => restore(before), 6000);
}

// ---------------- Последние записи и «Все записи» ----------------

function render() {
  renderDriveBalance();
  renderRecent();
  if (!ui.allView.hidden) renderFeed();
}

/** Текст записи с цветной меткой: «Финансы:» выделена. */
function entryText(e) {
  const frag = document.createDocumentFragment();
  const { tag, rest } = splitTag(e.text, KNOWN_TAGS);
  if (tag) {
    const lb = document.createElement('span');
    lb.className = 'lb';
    lb.textContent = tag + ': ';
    frag.append(lb, tag === RECEIPT_TAG ? receiptLabel(rest) : rest);
  } else frag.append(e.text);
  return frag;
}

/** Главный экран: записи за сегодня по одной строке, новые сверху; лишние обрезает высота экрана. */
function renderRecent() {
  const now = Date.now();
  const list = entries.filter(e => isSameDay(e.ts, now)).sort((a, b) => b.ts - a.ts).slice(0, 40);
  ui.recent.replaceChildren();
  if (!list.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Сегодня записей ещё нет.';
    ui.recent.append(li);
    return;
  }
  for (const e of list) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.id = e.id;
    const status=isPurchaseFact(e)?({received:'Принято на ПК',rejected:'Отклонено ПК'}[e.delivery]||'Расход ждёт ПК'):'';
    b.setAttribute('aria-label', `${formatTime(e.ts)}: ${e.text}. ${status||'Нажмите, чтобы изменить'}`);
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = formatTime(e.ts);
    const preview=document.createElement('span');preview.className='txt';preview.append(entryText(e));
    if(status){preview.append(' · '+status);b.title=e.deliveryError||status;}
    b.append(time,preview);
    li.append(b);
    ui.recent.append(li);
  }
}

/** Открыть «Все записи» (по желанию — сразу правку записи). «Назад» телефона закрывает экран. */
function openAll(editId = null) {
  closeMenu();
  editingId = editId;
  ui.search.value = '';
  ui.homeView.hidden = true;
  ui.allView.hidden = false;
  history.pushState({ view: 'all' }, '');
  renderFeed();
  window.scrollTo(0, 0);
}
function closeAll() {
  editingId = null;
  ui.allView.hidden = true;
  ui.homeView.hidden = false;
  renderRecent();
}

/** Группы сортируются по выгрузке, внутри — по времени записи; новая очередь всегда первая. */
function renderFeed() {
  const q=normalizeForSearch(ui.search.value.trim()), section=$('filterSection').value, state=$('filterState').value;
  const list=entries.filter(e=>(!q||normalizeForSearch(e.text).includes(q))&&(!section||recordKind(e)===section)&&(!state||(e.delivery||(e.exportedAt?'sent':'new'))===state)).sort((a,b)=>b.ts-a.ts);
  ui.feedTitle.textContent=q?`Найдено: ${list.length}`:`Все записи · ${list.length}`;
  ui.feed.replaceChildren();
  const filtered=!!(q||section||state), fresh=list.filter(e=>!e.exportedAt);
  if(fresh.length)ui.feed.append(feedGroup(null,fresh));
  for(const batch of exportBatches){
    const group=list.filter(e=>exportGroupKey(e)===batch.id);
    // Сохранённый файл доступен для повтора даже после удаления его записей с телефона.
    if(group.length||!filtered)ui.feed.append(feedGroup(batch,group));
  }
  if(!ui.feed.children.length){const empty=document.createElement('li');empty.className='empty';empty.textContent=filtered?'Ничего не найдено.':'Записей ещё нет.';ui.feed.append(empty);}
}
function feedGroup(batch, list) {
  const li=document.createElement('li');li.className='batch'+(batch?'':' batch-new');
  const head=document.createElement('header');head.className='batch-head';
  const title=document.createElement('h2');title.textContent=batch?formatShort(batch.at).replace(' ',' · '):'Не отправлены';
  if(batch)title.title='Выгрузка '+formatLocal(batch.at);
  const count=document.createElement('span');count.className='batch-count';
  const total=batch?batch.records.length:entries.filter(e=>!e.exportedAt).length;
  count.textContent='· '+(list.length&&list.length!==total?list.length+' из '+total:total)+' зап.';
  const action=document.createElement('button');action.type='button';action.disabled=exportBusy;
  if(batch){
    action.className='batch-repeat';action.innerHTML='<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 8a8 8 0 0 0-14-3L3 8m0-5v5h5M4 16a8 8 0 0 0 14 3l3-3m0 5v-5h-5"/></svg>';
    action.setAttribute('aria-label','Отправить CSV повторно: '+formatShort(batch.at));action.title='Отправить CSV этой группы повторно';
    action.onclick=()=>openRepeat(batch);
  }else{action.className='batch-send';action.textContent='ОТПРАВИТЬ';action.title='Отправить CSV всех неотправленных записей';action.onclick=()=>exportCsv('new','share').catch(exportError);}
  head.append(title,count,action);
  const rows=document.createElement('ul');rows.className='batch-list';rows.append(...list.map(e=>e.id===editingId?editorItem(e):entryItem(e)));
  li.append(head,rows);return li;
}
/** Краткие строки по макету; чеки используют текст главного экрана, исходник остаётся в редакторе. */
function entryItem(e) {
  const li=document.createElement('li'), b=document.createElement('button');b.type='button';b.className='entry'+(e.exportedAt?' exported':'');b.dataset.id=e.id;
  b.setAttribute('aria-label',`${formatLocal(e.ts)}: ${e.text}. Нажмите, чтобы изменить`);b.title=e.text;
  const src=document.createElement('span');src.className='src';
  const kind=recordKind(e), symbol={time:'clock',receipt:'qr'}[kind]||kind;
  src.innerHTML=`<svg aria-hidden="true"><use href="#${symbol}"/></svg>`;
  const txt=document.createElement('span');txt.className='txt';const title=document.createElement('span');title.className='entry-title';
  const p=e.payload, purchaseFact=isPurchaseFact(e), money=p?.amount?(p.amount/100).toLocaleString('ru-RU',{minimumFractionDigits:p.amount%100?2:0})+' ₽':'';
  if(kind==='receipt')title.append(entryText(e));
  else title.textContent=p?.kind==='finance'?(p.planned||purchaseFact?p.text:p.mode==='transfer'?p.account+' → '+p.to_account:p.article)+(money?' · '+money:''):(p?.text||splitTag(e.text,KNOWN_TAGS).rest||e.text);
  const meta=document.createElement('span');meta.className='meta';
  const applied=purchaseFact&&drive.state.snapshot?.balances?.applied?.find(row=>row.id===e.id&&row.revision===e.updatedAt);
  const accountName=applied?.account||p?.account||(purchaseFact?'Накопительный счёт':'');
  const detail=p?.kind==='finance'?[p.planned?'План':accountName,{expense:'Расход',income:'Доход',transfer:'Перевод'}[p.mode]]:[p?.client?.name,p?.project?.name,p?.folder?.name];
  meta.textContent=[...detail,({received:'Принято на ПК',waiting:'Требует внимания',rejected:'Отклонено ПК'}[e.delivery]||(e.cloudRevision?'На Диске · ждёт ПК':e.cloudSending?'Ожидает подтверждения Диска':e.exportedAt?'Выгружено':'Новое'))].filter(Boolean).join(' · ');if(e.deliveryError)meta.title=e.deliveryError;
  const time=document.createElement('span');time.className='time';time.textContent=formatTime(e.ts);time.title=formatLocal(e.ts);
  txt.append(title,meta);b.append(src,txt,time);li.append(b);return li;
}
function openRepeat(batch) {
  repeatingBatch=batch;$('repeatInfo').textContent=formatShort(batch.at)+' · '+batch.records.length+' зап.';
  $('repeatPreview').replaceChildren(...batch.records.map(e=>{const li=document.createElement('li');if(recordKind(e)==='receipt')li.append(entryText(e));else li.textContent=e.text;return li;}));$('repeatDlg').showModal();
}
function exportError(err) { showToast('Не удалось выгрузить: '+(err?.message||err)+'. Записи сохранены.'); }

function editorItem(e) {
  const li = document.createElement('li');
  li.className = 'editor';
  const ta = document.createElement('textarea');
  ta.value = e.text;
  if(e.payload)ta.readOnly=true;
  ta.setAttribute('aria-label', 'Изменить запись');
  const meta = document.createElement('p');
  meta.className = 'meta';
  meta.textContent = `${formatLocal(e.ts)} · ${e.source === 'voice' ? 'голосом' : 'текстом'}` +
    (e.exportedAt ? ` · выгружено ${formatShort(e.exportedAt)} (после правки выгрузится снова)` : '');
  const row = document.createElement('div');
  row.className = 'row';
  row.append(
    button('Сохранить', 'save', () => updateEntry(e, ta.value)),
    button('Удалить', 'danger', () => removeEntry(e)),
    button('Отмена', '', () => { editingId = null; render(); }),
  );
  if(e.payload&&!isPurchaseFact(e))row.prepend(button('Изменить поля','',()=>editStructured(e)));
  if(recordKind(e)==='idea')row.append(button('В задачу','',()=>{if(ui.text.value.trim()||amount){showToast('Сначала сохраните текущий черновик.');return;}closeAll();setTag('Задача');ui.text.value=e.payload?.text||e.text.replace(/^Иде[яи]:\s*/, '');saveDraftSoon();updateSaveButton();}));
  li.append(ta, meta, row);
  queueMicrotask(() => { ta.focus(); li.scrollIntoView({ block: 'nearest' }); });
  return li;
}

function button(label, cls, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  if (cls) b.className = cls;
  b.addEventListener('click', onClick);
  return b;
}

function editStructured(e){
  if(ui.text.value.trim()||amount){showToast('Сначала сохраните текущий черновик.');return;}
  if(hasPendingPurchaseFact(e)){showToast('Расход по этой покупке ждёт ПК.');return;}
  if(isLocked(e)){showToast('Запись уже передана. Исправьте её в Органайзере, чтобы не создавать расхождения.');return;}
  const p=e.payload;closeAll();structuredEditing=e;
  setTag({finance:null,task:'Задача',note:'Заметка',idea:'Идея',time:'Время',work:'Работа'}[p.kind]);
  ui.text.value=p.text||'';draftVoice=e.source==='voice';
  const values={...p,project:captureForm.fieldValue('projects',p.project),client:p.client?.id?String(p.client.id):'',folder:captureForm.fieldValue('folders',p.folder),activity:p.activity?.id?String(p.activity.id):'',from:p.account,to:p.to_account,workAmount:p.kind==='work'?String(p.amount/100).replace('.',','):''};
  captureForm.restore({tag:selectedTag,mode:p.mode||'expense',planned:p.planned===true,date:p.day?new Date(p.day+'T12:00:00').toLocaleDateString('ru-RU'):undefined,values});
  activeDraftSlot=draftSlot(selectedTag,p.planned===true);amount=p.kind==='finance'?String(p.amount/100).replace('.',','):'';account=p.account||account;cat=p.article||null;renderFin();saveDraftSoon();updateSaveButton();
}

async function updateEntry(e, newText) {
  const text = newText.trim();
  if (!text) { showToast('Текст пустой. Чтобы убрать запись, нажмите «Удалить».'); return; }
  if(e.payload&&text!==e.text){showToast('Для записи с полями используйте «Изменить поля».');return;}
  const changed = text===e.text?{...e}:{...e,text,updatedAt:Date.now(),exportedAt:null,exportBatch:null,delivery:undefined,deliveryError:undefined};
  try{await db.saveCapture(changed);}catch{showToast('Запись уже передана. Исправьте её в Органайзере.');return;}
  entries = entries.map(x => x.id === e.id ? changed : x);
  editingId = null;
  render();
  showToast('Изменено');drive.schedule(true);
}

async function removeEntry(e) {
  if(hasPendingPurchaseFact(e)){showToast('Расход по этой покупке ждёт ПК.');return;}
  if(isFinancialLocked(e)){showToast('Запись уже передана. Исправьте её в Органайзере.');return;}
  try{await db.removeCapture(e.id);}catch{showToast('Запись уже передана. Исправьте её в Органайзере.');return;}
  entries = entries.filter(x => x.id !== e.id);
  editingId = null;
  render();
  showToast('Удалено', 'Отменить', async () => {
    await db.putEntry(e);
    entries.push(e);
    render();
    showToast('Запись возвращена');
  }, 7000);
}

// ---------------- Чек по QR (задача 4) ----------------
// Камера читает QR-код кассового чека встроенным распознавателем Chrome (BarcodeDetector).
// Запись — «Чек: t=…&s=…&fn=…&i=…&fp=…&n=1»: позиции и статьи подберёт компьютер.

let detector = null;       // распознаватель QR Chrome (если он есть в телефоне)
let jsQRready = null;      // второй распознаватель — библиотека jsQR (lib/jsQR.js), грузится при первом поиске
let scanStream = null;     // видео с камеры, пока открыт сканер
let scanTimer = 0;

async function openScan() {
  if (!detector && 'BarcodeDetector' in window) {
    try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch { /* нет — справится jsQR */ }
  }
  ui.scanHint.textContent = 'Наведите камеру на QR-код чека';
  hidePhoto();
  ui.scanDlg.showModal();
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    if (!ui.scanDlg.open) { stopCamera(); return; }        // успели закрыть, пока камера включалась
    ui.scanVideo.srcObject = scanStream;
    ui.scanVideo.play().catch(() => {});   // не ждём: пока кадра нет, поиск просто повторяется
    scanLoop();
  } catch {
    ui.scanHint.textContent = 'Камера недоступна — снимите чек («Снять») или выберите снимок («Галерея»)';
  }
}

/** Несколько раз в секунду ищем QR-код в кадре. */
async function scanLoop() {
  if (!scanStream) return;
  try {
    const codes = detector ? await detector.detect(ui.scanVideo) : await readCodes(videoFrame());
    if (await takeCodes(codes)) return;
  } catch { /* кадр ещё не готов — попробуем следующий */ }
  scanTimer = setTimeout(scanLoop, 250);
}

/** Кадр видео на холсте (длинная сторона до 800 точек) — для jsQR, если распознавателя Chrome нет. */
function videoFrame() {
  const v = ui.scanVideo;
  if (!v.videoWidth) throw new Error('кадра ещё нет');
  const k = Math.min(1, 800 / Math.max(v.videoWidth, v.videoHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(v.videoWidth * k);
  c.height = Math.round(v.videoHeight * k);
  c.getContext('2d', { willReadFrequently: true }).drawImage(v, 0, 0, c.width, c.height);
  return c;
}

/** Загрузить jsQR один раз (файл лежит в программе, работает и без сети). */
function loadJsQR() {
  jsQRready ??= new Promise((ok, fail) => {
    const s = document.createElement('script');
    s.src = 'lib/jsQR.js';
    s.onload = () => ok(window.jsQR);
    s.onerror = () => { jsQRready = null; fail(new Error('jsQR не загрузился')); };
    document.head.append(s);
  });
  return jsQRready;
}

/** QR-коды на холсте: сначала распознаватель Chrome, не нашёл — jsQR (задача 5). Вернёт [{ rawValue }]. */
async function readCodes(canvas) {
  if (detector) {
    try {
      const codes = await detector.detect(canvas);
      if (codes.length) return codes;
    } catch { /* попробуем jsQR */ }
  }
  try {
    const jsQR = await loadJsQR();
    const img = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height);
    const found = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
    return found ? [{ rawValue: found.data }] : [];
  } catch {
    return [];
  }
}

/** Найден QR-код чека → закрыть сканер и сохранить; чужой QR — подсказка. */
async function takeCodes(codes) {
  for (const c of codes) {
    const raw = (c.rawValue || '').trim();
    if (parseReceiptQr(raw)) {
      closeScan();
      await saveReceipt(raw);
      return true;
    }
  }
  if (codes.length) ui.scanHint.textContent = 'Это не QR-код кассового чека';
  return false;
}

function stopCamera() {
  clearTimeout(scanTimer);
  if (scanStream) scanStream.getTracks().forEach(t => t.stop());
  scanStream = null;
  ui.scanVideo.srcObject = null;
}
function closeScan() {
  stopCamera();
  hidePhoto();
  if (ui.scanDlg.open) ui.scanDlg.close();
}

// ---------------- Снимок чека: сначала ищем сами, не нашли — масштаб пальцами (задача 5) ----------------
// На фото с телефона QR-код мелкий, и распознаватель его не видит. Поэтому ищем по частям снимка (каждая
// часть увеличивается), а если не вышло — снимок встаёт на место видео: пальцами приблизить код и поставить
// в рамку; когда пальцы отпущены, ищем код в рамке.

let photo = null;              // снимок в окне: { img, s — масштаб (точек экрана на точку снимка), fit — масштаб «целиком», ox, oy — сдвиг }
const touches = new Map();     // пальцы на снимке: id → {x, y}
let lookTimer = 0;
const NOT_FOUND = 'Код не найден. Приблизьте его пальцами и поставьте в рамку';

/** «Снять» или «Галерея»: снимок камерой телефона или готовая картинка — ищем на ней QR-код. */
async function scanPhoto(file) {
  stopCamera();
  let img;
  try {
    img = await createImageBitmap(file);
  } catch {
    ui.scanHint.textContent = 'Не удалось открыть фото';
    return;
  }
  showPhoto(img);
  ui.scanHint.textContent = 'Ищу QR-код на фото…';
  for (const r of photoParts(img.width, img.height)) {
    if (!photo || photo.img !== img || touches.size) return;   // закрыли, выбрали другой снимок или уже двигают пальцами
    if (await findIn(img, r)) return;
  }
  if (photo && photo.img === img) ui.scanHint.textContent = NOT_FOUND;
}

/** Где искать на снимке: весь, потом 4 и 9 частей внахлёст (так мелкий код становится крупнее). */
function photoParts(w, h) {
  const parts = [{ x: 0, y: 0, w, h }];
  for (const n of [2, 3]) {
    const size = 1.5 / n;                       // часть в полтора раза больше шага — соседние перекрываются
    const step = (1 - size) / (n - 1);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) parts.push({ x: j * step * w, y: i * step * h, w: size * w, h: size * h });
    }
  }
  return parts;
}

/** Найти QR-код чека в части снимка: часть рисуется отдельно, крупно (длинная сторона ~1000 точек). */
async function findIn(img, r) {
  const k = 1000 / Math.max(r.w, r.h);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(r.w * k));
  c.height = Math.max(1, Math.round(r.h * k));
  c.getContext('2d', { willReadFrequently: true }).drawImage(img, r.x, r.y, r.w, r.h, 0, 0, c.width, c.height);
  return takeCodes(await readCodes(c));
}

/** Показать снимок на месте видео — целиком, по центру, с рамкой. */
function showPhoto(img) {
  ui.scanVideo.hidden = true;
  ui.scanCanvas.hidden = false;
  ui.scanFrame.hidden = false;
  const cw = ui.scanCanvas.clientWidth, ch = ui.scanCanvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  ui.scanCanvas.width = Math.round(cw * dpr);
  ui.scanCanvas.height = Math.round(ch * dpr);
  const fit = Math.min(cw / img.width, ch / img.height);
  photo = { img, s: fit, fit, ox: (cw - img.width * fit) / 2, oy: (ch - img.height * fit) / 2 };
  touches.clear();
  drawPhoto();
}

function hidePhoto() {
  clearTimeout(lookTimer);
  photo = null;
  touches.clear();
  ui.scanCanvas.hidden = true;
  ui.scanFrame.hidden = true;
  ui.scanVideo.hidden = false;
}

function drawPhoto() {
  const ctx = ui.scanCanvas.getContext('2d');
  const dpr = ui.scanCanvas.width / ui.scanCanvas.clientWidth;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, ui.scanCanvas.width, ui.scanCanvas.height);
  ctx.setTransform(dpr * photo.s, 0, 0, dpr * photo.s, dpr * photo.ox, dpr * photo.oy);
  ctx.drawImage(photo.img, 0, 0);
}

/** Точка пальца относительно снимка на экране. */
function touchPoint(ev) {
  const b = ui.scanCanvas.getBoundingClientRect();
  return { x: ev.clientX - b.left, y: ev.clientY - b.top };
}
/** Середина между пальцами и расстояние между ними (у одного пальца расстояние 0). */
function spread(points) {
  const p = [...points];
  const mid = { x: p.reduce((a, q) => a + q.x, 0) / p.length, y: p.reduce((a, q) => a + q.y, 0) / p.length };
  const dist = p.length > 1 ? Math.hypot(p[0].x - p[1].x, p[0].y - p[1].y) : 0;
  return { mid, dist };
}

function photoDown(ev) {
  if (!photo) return;
  try { ui.scanCanvas.setPointerCapture(ev.pointerId); } catch { /* палец уже отпущен */ }
  touches.set(ev.pointerId, touchPoint(ev));
  clearTimeout(lookTimer);
}

/** Один палец двигает снимок, два — ещё и масштабируют; точка между пальцами остаётся под пальцами. */
function photoMove(ev) {
  if (!photo || !touches.has(ev.pointerId)) return;
  const a = spread(touches.values());
  touches.set(ev.pointerId, touchPoint(ev));
  const b = spread(touches.values());
  const zoom = a.dist && b.dist ? b.dist / a.dist : 1;
  const s = Math.min(Math.max(photo.s * zoom, photo.fit), photo.fit * 15);
  const k = s / photo.s;
  photo.ox = b.mid.x - (a.mid.x - photo.ox) * k;
  photo.oy = b.mid.y - (a.mid.y - photo.oy) * k;
  photo.s = s;
  drawPhoto();
}

/** Пальцы отпущены — через мгновение ищем код в рамке. */
function photoUp(ev) {
  touches.delete(ev.pointerId);
  if (photo && !touches.size) lookTimer = setTimeout(lookInFrame, 300);
}

/** Искать QR-код в рамке (с небольшим запасом по краям). */
async function lookInFrame() {
  if (!photo) return;
  const c = ui.scanCanvas.getBoundingClientRect(), f = ui.scanFrame.getBoundingClientRect();
  const pad = f.width * 0.1;
  const x1 = Math.max(0, (f.left - c.left - pad - photo.ox) / photo.s);
  const y1 = Math.max(0, (f.top - c.top - pad - photo.oy) / photo.s);
  const x2 = Math.min(photo.img.width, (f.right - c.left + pad - photo.ox) / photo.s);
  const y2 = Math.min(photo.img.height, (f.bottom - c.top + pad - photo.oy) / photo.s);
  if (x2 - x1 < 8 || y2 - y1 < 8) { ui.scanHint.textContent = NOT_FOUND; return; }
  ui.scanHint.textContent = 'Ищу QR-код в рамке…';
  if (!await findIn(photo.img, { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }) && photo) ui.scanHint.textContent = NOT_FOUND;
}

async function saveReceipt(raw) {
  const text = applyTag(raw, RECEIPT_TAG);
  if (entries.some(e => e.text === text)) {
    showToast(`Этот чек уже сохранён: ${receiptLabel(raw)}`);
    return;
  }
  const now = Date.now();
  const entry = { id: newId(), ts: now, createdAt: now, updatedAt: now, text, source: 'text', exportedAt: null };
  try {
    await db.saveCapture(entry);
  } catch (err) {
    showToast('Не удалось сохранить чек: ' + (err && err.message || err));
    return;
  }
  entries=entries.filter(e=>e.id!==entry.id);entries.push(entry);
  render();
  showToast(`Чек сохранён: ${receiptLabel(raw)}`);drive.schedule(true);
}

// ---------------- Сообщения ----------------

let toastTimer = 0;
function showToast(text, actionLabel, action, ms = 3500) {
  clearTimeout(toastTimer);
  ui.toastText.textContent = text;
  ui.toastAction.hidden = !actionLabel;
  ui.toastAction.textContent = actionLabel || '';
  ui.toastAction.onclick = action ? () => { hideToast(); action(); } : null;
  ui.toast.hidden = false;
  toastTimer = setTimeout(hideToast, actionLabel ? Math.max(ms, 6000) : ms);
}
function hideToast() { ui.toast.hidden = true; }

// ---------------- Выгрузка ----------------

/** Выгрузить записи CSV: how = 'share' | 'download' | 'copy'. После удачи — отметить выгруженными. */
/** Создать новую группу; внешняя передача не меняет снимок во время ожидания Android. */
async function exportCsv(mode, how, from, to) {
  if(exportBusy)return;
  const list=selectForExport(entries,mode,from,to);
  if(!list.length){showToast('Нет записей к выгрузке.');return;}
  const batch=makeExportBatch(list,newId(),Date.now());
  exportBusy=true;render();
  try { const done=await deliverFile(batch,how);if(done)await markExported(list,done,batch); }
  finally {exportBusy=false;render();}
}
async function deliverFile(batch, how) {
  if(how==='share')return shareFile(batch.csv,batch.name,'text/csv');
  if(how==='download')return downloadFile(batch.csv,batch.name,'text/csv;charset=utf-8')&&'download';
  return await copyText(batch.csv.replace(/^\uFEFF/,''))&&'copy';
}
/** Повтор отправляет прежний файл и не переносит записи в новую группу. */
async function resendBatch(batch) {
  if(!batch||exportBusy)return;
  exportBusy=true;$('repeatSend').disabled=true;
  try {
    const done=await deliverFile(batch,'share');
    if(done){$('repeatDlg').close();showToast(`Повторно выгружено: ${batch.records.length} зап.`);}
  }finally{exportBusy=false;$('repeatSend').disabled=false;render();}
}

/**
 * «Поделиться» файлом через меню Android (Telegram, почта, Диск…).
 * Если браузер не умеет делиться файлами — скачиваем. Отмена в меню «Поделиться» — не выгрузка.
 */
async function shareFile(text, name, type) {
  const file = new File([text], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: name });
      return 'share';
    } catch (err) {
      if (err && err.name === 'AbortError') { showToast('Отправка отменена — записи не отмечены.'); return false; }
      // другая ошибка — пробуем скачать
    }
  }
  return downloadFile(text, name, type) && 'download';
}

/** Скачивание: ссылка на Blob с атрибутом download. */
function downloadFile(text, name, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
  return true;
}

/** Копирование в буфер обмена (запасной путь, если файлы не передаются). */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    if (!ok) showToast('Не удалось скопировать.');
    return ok;
  }
}

/** Записи, файл группы и отмена фиксируются в одной транзакции. */
async function markExported(list, how, batch) {
  const selected=new Map(list.map(e=>[e.id,e]));
  const current=entries.filter(e=>selected.has(e.id)&&e.updatedAt===selected.get(e.id).updatedAt);
  const items=current.map(e=>({id:e.id,prev:e.exportedAt||null,prevBatch:e.exportBatch||null}));
  const changed=current.map(e=>({...e,exportedAt:batch.at,exportBatch:batch.id}));
  const next=mergeExportBatches([batch],exportBatches),prevLast=await db.getSetting('lastExportAt')||null;
  await db.putState(changed,{exportBatches:next,lastExportAt:batch.at,lastExportBatch:{at:batch.at,groupId:batch.id,prevLast,items}});
  const byId=new Map(changed.map(e=>[e.id,e]));entries=entries.map(e=>byId.get(e.id)||e);exportBatches=next;
  render();
  const verb=how==='copy'?'Скопировано':how==='download'?'Скачано в Загрузки':'Передано';
  showToast(`${verb}: ${list.length} зап.`,'Отменить отметку',()=>undoExport().catch(exportError),8000);
}
async function undoExport() {
  const batch=await db.getSetting('lastExportBatch');
  if(!batch?.items?.length){showToast('Отменять нечего.');return;}
  const prev=new Map(batch.items.map(e=>[e.id,e]));
  const changed=entries.filter(e=>prev.has(e.id)&&e.exportedAt===batch.at).map(e=>({...e,exportedAt:prev.get(e.id).prev,exportBatch:prev.get(e.id).prevBatch||null}));
  const next=exportBatches.filter(e=>e.id!==batch.groupId);
  await db.putState(changed,{exportBatches:next,lastExportAt:batch.prevLast||null,lastExportBatch:null});
  const byId=new Map(changed.map(e=>[e.id,e]));entries=entries.map(e=>byId.get(e.id)||e);exportBatches=next;render();showToast(`Отметка снята: ${changed.length} зап.`);
}
/** Старые отправки группируются по ранее сохранённому общему времени, без изменения id и версии. */
async function loadExportBatches() {
  const saved=await db.getSetting('exportBatches'), next=mergeExportBatches(saved);
  const known=new Set(next.map(e=>e.id)),groups=new Map();
  for(const e of entries){const key=exportGroupKey(e);if(!key||known.has(key))continue;if(!groups.has(key))groups.set(key,[]);groups.get(key).push(e);}
  for(const [id,list] of groups)next.push(makeExportBatch(list,id,list[0].exportedAt));
  exportBatches=mergeExportBatches(next);
  if(groups.size)await db.putState([],{exportBatches});
}

// ---------------- Резервная копия ----------------

async function backupJson() {
  const data = {
    app: 'zahvat', format: 1, savedAt: new Date().toISOString(),
    entries, settings: Object.fromEntries(Object.entries(await db.getAllSettings()).filter(([k])=>!k.startsWith('drive'))),
  };
  downloadFile(JSON.stringify(data, null, 1), `zahvat_backup_${fileStamp()}.json`, 'application/json');
  await db.setSetting('lastBackupAt', Date.now());
  showToast(`Резервная копия: ${entries.length} зап. — в Загрузках.`);
}

async function restoreJson(file) {
  let data;
  try { data = JSON.parse(await file.text()); }
  catch { showToast('Это не файл резервной копии (JSON не читается).'); return; }
  const incoming = Array.isArray(data) ? data : data && data.app === 'zahvat' && Array.isArray(data.entries) ? data.entries : null;
  if (!incoming) { showToast('В файле нет записей «Захвата».'); return; }
  // Сравниваем с тем, что лежит в базе прямо сейчас (а не со списком в памяти)
  const { toWrite, added, updated, skipped } = mergeEntries(await db.getAllEntries(), incoming);
  const settings=await db.getAllSettings(), restoredSettings={};
  exportBatches=mergeExportBatches(settings.exportBatches,data.settings?.exportBatches);
  restoredSettings.exportBatches=exportBatches;
  // Настройки из копии берём только те, которых здесь нет
  if (data.settings && typeof data.settings === 'object') {
    for(const [k,v] of Object.entries(data.settings))if(!(k in settings)&&k!=='exportBatches'&&!k.startsWith('drive'))restoredSettings[k]=v;
  }
  await db.putState(toWrite,restoredSettings);
  const fl = await db.getSetting('finLists');
  if (fl && fl.accounts && fl.cats) { lists = fl; renderFin(); }
  const catalog=await db.getSetting('captureCatalog');if(catalog?.app==='zahvat-catalog')captureForm.catalog=catalog;captureForm.lists=lists;captureForm.render();renderFin();
  await restorePhoneSettings();captureForm.render();renderFin();
  entries = await db.getAllEntries();
  await loadExportBatches();render();
  drive.schedule(true);
  showToast(`Восстановлено: добавлено ${added}, обновлено ${updated}, без изменений ${skipped}.`);
}

// ---------------- Меню и окно выгрузки ----------------

async function openMenu() {
  const fresh = entries.filter(e => !e.exportedAt).length;
  const last = await db.getSetting('lastExportAt');
  ui.menuInfo.textContent = `Новых: ${fresh} · всего: ${entries.length}\n` +
    `Последняя выгрузка: ${last ? formatShort(last) : 'ещё не было'}\nВерсия ${APP_VERSION} · ${offlineReady?'Готово без интернета':'Подготовка работы без интернета'}`;
  ui.listsInfo.textContent = lists.loadedAt
    ? `Счетов ${lists.accounts.length}, статей ${lists.cats.length} · загружено ${formatShort(lists.loadedAt)}`
    : 'Сейчас примеры — загрузите файл из модуля Финансов';
  ui.menu.hidden = false;
  ui.btnMenu.setAttribute('aria-expanded', 'true');
  ui.menu.querySelector('button').focus();
}
function closeMenu() {
  ui.menu.hidden = true;
  ui.btnMenu.setAttribute('aria-expanded', 'false');
}

function isoDate(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

function openExportDialog() {
  const today = new Date();
  ui.form.from.value = isoDate(new Date(today.getFullYear(), today.getMonth(), 1));
  ui.form.to.value = isoDate(today);
  updateExportCount();
  ui.dlg.showModal();
}
function updateExportCount() {
  const mode = ui.form.mode.value;
  ui.periodBox.hidden = mode !== 'period';
  const n = selectForExport(entries, mode, ui.form.from.value, ui.form.to.value).length;
  ui.exportCount.textContent = `Записей к выгрузке: ${n}`;
}

async function onMenuAction(act) {
  closeMenu();
  try {
    if (act === 'all') openAll();
    else if (act === 'drive') openDriveDialog();
    else if (act === 'regular') regular.open();
    else if (act === 'settings') openSettings();
    else if (act === 'lists') ui.fileLists.click();
    else if (act === 'share' || act === 'download' || act === 'copy') await exportCsv('new', act);
    else if (act === 'period') openExportDialog();
    else if (act === 'undo') await undoExport();
    else if (act === 'backup') await backupJson();
    else if (act === 'restore') ui.file.click();
  } catch (err) {
    showToast('Ошибка: ' + (err && err.message || err));
  }
}

// ---------------- Запуск ----------------

function wire() {
  $('viewCapture').onclick=()=>setPhoneView(false);
  $('viewPlan').onclick=()=>setPhoneView(true);
  $('settingsClose').onclick=()=>$('settingsDialog').close();
  $('driveClose').onclick=()=>$('driveDlg').close();
  $('driveConnect').onclick=()=>ui.fileLists.click();
  $('driveNow').onclick=()=>{drive.schedule(true);};
  $('driveDisconnect').onclick=async()=>{await drive.disconnect();openDriveDialog();};
  $('repeatCancel').onclick=()=>$('repeatDlg').close();
  $('repeatSend').onclick=()=>resendBatch(repeatingBatch).catch(exportError);
  $('showAll').onclick=()=>openAll();
  for(const id of ['filterSection','filterState'])$(id).onchange=()=>{editingId=null;renderFeed();};
  ui.text.addEventListener('input', () => {
    if (dictation.recording) dictation.resetSession();   // правка руками во время диктовки
    saveDraftSoon();
    updateSaveButton();
  });
  ui.text.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); saveEntry(); }
  });
  ui.mic.addEventListener('click', () => {if(!ui.allView.hidden){closeAll();history.replaceState({view:'home'},'');}dictation.toggle();});
  // Метки не забирают фокус у поля (клавиатура не прячется), повторное нажатие снимает выбор
  ui.tags.addEventListener('mousedown', (ev) => { if (ev.target.closest('.tag')) ev.preventDefault(); });
  ui.tags.addEventListener('click', (ev) => {
    const b = ev.target.closest('.tag');
    if (!b) return;
    changeSection(b.dataset.tag||null);
    saveDraftSoon();
  });
  // «Сохранить» и «Стереть» не забирают фокус у поля — клавиатура не прыгает
  ui.save.addEventListener('mousedown', (ev) => ev.preventDefault());
  ui.save.addEventListener('click', saveEntry);
  ui.clear.addEventListener('mousedown', (ev) => ev.preventDefault());
  ui.clear.addEventListener('click', clearInput);

  // Расход: своя клавиатура (системная при нажатии прячется), счёт, статья (повторное нажатие снимает)
  ui.pad.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-key]');
    if (b) pressKey(b.dataset.key);
  });
  ui.accounts.addEventListener('change', () => {
    account = ui.accounts.value;
    try { localStorage.setItem(ACCOUNT_KEY, account); } catch { /* не страшно */ }
    renderFin();
    saveDraftSoon();
  });

  // Последняя запись на главном → «Все записи» с её правкой
  ui.recent.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-id]');
    if (b) openAll(b.dataset.id);
  });
  ui.btnBack.addEventListener('click', () => history.back());
  ui.btnScan.addEventListener('click', openScan);
  ui.btnScanClose.addEventListener('click', closeScan);
  ui.scanDlg.addEventListener('close', () => { stopCamera(); hidePhoto(); });   // «Назад» телефона тоже закрывает окно
  ui.scanCanvas.addEventListener('pointerdown', photoDown);
  ui.scanCanvas.addEventListener('pointermove', photoMove);
  ui.scanCanvas.addEventListener('pointerup', photoUp);
  ui.scanCanvas.addEventListener('pointercancel', photoUp);
  // «Снять» — сразу камера, «Галерея» — готовый снимок чека (задача 5)
  ui.btnScanPhoto.addEventListener('click', () => ui.filePhoto.click());
  ui.btnScanGallery.addEventListener('click', () => ui.fileGallery.click());
  for (const input of [ui.filePhoto, ui.fileGallery]) {
    input.addEventListener('change', async () => {
      const f = input.files[0];
      input.value = '';
      if (f) await scanPhoto(f);
    });
  }
  window.addEventListener('popstate', () => { if (!ui.allView.hidden) closeAll(); });
  ui.search.addEventListener('input', () => { editingId = null; renderFeed(); });

  ui.feed.addEventListener('click', (ev) => {
    const b = ev.target.closest('.entry');
    if (b) { editingId = b.dataset.id; render(); }
  });

  ui.btnMenu.addEventListener('click', () => (ui.menu.hidden ? openMenu() : closeMenu()));
  ui.menu.addEventListener('click', (ev) => {
    const b = ev.target.closest('button[data-act]');
    if (b) onMenuAction(b.dataset.act);
  });
  document.addEventListener('click', (ev) => {
    if (!ui.menu.hidden && !ev.target.closest('.menu-wrap')) closeMenu();
  });
  document.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !ui.menu.hidden) { closeMenu(); ui.btnMenu.focus(); }
  });

  ui.form.addEventListener('change', updateExportCount);
  ui.form.addEventListener('submit', async (ev) => {
    const how = ev.submitter && ev.submitter.value;
    if (!how || how === 'cancel') return;   // окно закроется само (method="dialog")
    const { mode, from, to } = ui.form;
    try { await exportCsv(mode.value, how, from.value, to.value); }
    catch (err) { showToast('Ошибка: ' + (err && err.message || err)); }
  });

  ui.fileLists.addEventListener('change', async () => {
    const f = ui.fileLists.files[0];
    ui.fileLists.value = '';
    if (f) {
      try { await loadLists(f); }
      catch (err) { showToast('Не удалось загрузить: ' + (err && err.message || err)); }
    }
  });

  ui.file.addEventListener('change', async () => {
    const f = ui.file.files[0];
    ui.file.value = '';
    if (f) {
      try { await restoreJson(f); }
      catch (err) { showToast('Не удалось восстановить: ' + (err && err.message || err)); }
    }
  });

  // Черновик — сразу на диск, когда приложение сворачивают или закрывают
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) saveDraftNow();
    else render();   // мог смениться день
  });
  window.addEventListener('pagehide', saveDraftNow);
  window.addEventListener('online', updateStatus);
  window.addEventListener('offline', updateStatus);
}

async function init() {
  wire();
  prepareOffline();
  restoreDraft();
  history.replaceState({view:'home'},'');
  captureForm.lists=lists;captureForm.render();renderFin();
  updateStatus();
  // Просим браузер не стирать базу при нехватке места
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  try {
    const saved = await db.getSetting('finLists');
    if (saved && saved.accounts && saved.cats) lists = saved;
    const catalog=await db.getSetting('captureCatalog');if(catalog&&catalog.app==='zahvat-catalog'&&catalog.v===1)captureForm.catalog=catalog;
    await restorePhoneSettings();
    if(!draftBank.finance?.account)account=defaultAccount();
    captureForm.lists=lists;captureForm.render();
  } catch { /* остаются примеры */ }
  renderFin();
  try {
    entries = await db.getAllEntries();
    await loadExportBatches();
    if(pendingStructuredId)structuredEditing=entries.find(e=>e.id===pendingStructuredId&&!e.exportedAt)||null;
  } catch (err) {
    showToast('База недоступна: ' + (err && err.message || err) + '. Запишите текст и сделайте резервную копию позже.');
  }
  render();
  await phonePlan.init();
  if(preferences.start==='plan')setPhoneView(true);
  await drive.init();
  await refreshDrive();
}

/** Все файлы приложения заранее сохраняются локально; операции с данными сети не ждут. */
function prepareOffline() {
  if(!('serviceWorker' in navigator))return;
  const hadOld=!!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange',()=>{
    if(hadOld&&!exportBusy&&!ui.text.value.trim()&&!amount&&!ui.interim.textContent.trim()&&!dictation.recording&&!Object.values(captureForm.values).some(Boolean)&&!document.querySelector('dialog[open]')&&!Object.values(phonePlan.creation).some(Boolean))location.reload();
  });
  navigator.serviceWorker.register(new URL('./sw.js',import.meta.url),{updateViaCache:'none'})
    .then(()=>navigator.serviceWorker.ready).then(()=>{offlineReady=true;})
    .catch(()=>{if(!navigator.serviceWorker.controller&&navigator.onLine){ui.status.textContent='Подготовить открытие без интернета не удалось. Откройте приложение ещё раз при наличии связи.';}});
}


// Вкладка плана, остатки и подключение Google Диска (задача 36.3).
function setPhoneView(plan){
  $('captureView').hidden=plan;$('phonePlanView').hidden=!plan;
  $('viewCapture').setAttribute('aria-pressed',String(!plan));$('viewPlan').setAttribute('aria-pressed',String(plan));
  ui.btnScan.hidden=plan||!!selectedTag;ui.mic.hidden=plan;if(plan)phonePlan.refresh();
}
function isFinancialLocked(e){return isFinancial(e)&&!!(e.cloudRevision||e.cloudSending);}
async function refreshDrive(){
  entries=await db.getAllEntries();
  const c=await db.getSetting('captureCatalog'),fl=await db.getSetting('finLists');
  if(c?.app==='zahvat-catalog')captureForm.catalog=c;
  if(fl?.accounts&&fl.cats){lists=fl;captureForm.lists=lists;}
  // Не перерисовывать форму с незавершённым вводом при приходе квитанции.
  render();await phonePlan.refresh();if($('driveDlg').open)updateDriveDialog();
}
function renderDriveBalance(){
  const box=$('driveBalance');if(!box)return;
  const snapshot=drive.state.snapshot?.balances;
  const today=isoDate(new Date()),rows=adjustedBalances(snapshot,entries,today),a=rows?.find(r=>r.name===account);
  box.hidden=!a;if(!a)return;
  const money=n=>(n/100).toLocaleString('ru-RU',{maximumFractionDigits:2})+' ₽';
  $('driveAmount').textContent=`${a.name} ${money(a.estimated)} · свободно ${money(a.availableEstimated)}`;
  const time=new Date(snapshot.asOf).toLocaleString('ru-RU',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  $('driveTime').textContent=`ПК ${time}${a.pending?' · с новыми записями':''}${a.uncertain?' · есть неразобранные':''}`;
  box.title='Последний остаток компьютера с учётом ещё не принятых расходов, доходов и переводов. План не списывается.';
}
function updateDriveDialog(){
  $('driveInfo').textContent=drive.config?(drive.busy?'Идёт обмен…':drive.state.error||`Подключено${drive.last?' · обмен '+new Date(drive.last).toLocaleString('ru-RU'):''}`):'Обмен не подключён';
  $('driveNow').disabled=!drive.config||drive.busy;$('driveDisconnect').disabled=!drive.config;
}
function openDriveDialog(){updateDriveDialog();if(!$('driveDlg').open)$('driveDlg').showModal();}

init();
