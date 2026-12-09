'use strict';
// Takip ekranı: kalem listesi, otomatik arama + bot başlatma, hata sonrası kaldığı sayfadan devam,
// masaüstüne hata logu, Excel çıktısı, tek dosya yedek/geri yükleme.
const TARAMA_URL = 'https://stokkoordinasyon.saglik.gov.tr/islemler/TalepciSorgulama.aspx';
const YENIDEN_BEKLEME = 20000;         // hata sonrası sekme yeniden açılmadan önce bekleme
const AKTIF_ASAMALAR = ['form', 'sonuc', 'bot', 'yenidenArama'];

module.exports = function (ctx) {
  const { app, dialog, BrowserWindow, ipcMain, shell, fs, path } = ctx;
  const DOSYA = path.join(ctx.BASE, 'veri', 'takip.json');
  const bekle = (ms) => new Promise((r) => setTimeout(r, ms));
  const str = (v) => String(v == null ? '' : v).trim();
  const pencereler = { ilac: null, sarf: null };
  const penDon = (e) => { try { return BrowserWindow.fromWebContents(e.sender) || undefined; } catch (err) { return undefined; } };
  const turAdi = (t) => (t === 'sarf' ? 'Sarf' : 'İlaç');
  let kayitT = null;

  // ---------------- Veri ----------------
  function varsayilan() {
    return {
      surum: 1, sonId: 0, kalemler: [],
      botAyar: { yuzde: 50, min: 10, max: 50, adim: 5, gun: 180, hastaneTek: true, maxTeklif: 9999, maxSayfa: 9999, adimMs: 250, gecisSn: 600, deneme: 5 },
      botAyarSarf: { yuzde: 50, min: 10, max: 50, adim: 5, gun: 180, hastaneTek: true, maxTeklif: 9999, maxSayfa: 9999, adimMs: 250, gecisSn: 600, deneme: 5 },
      otoYeniden: true, maxYeniden: 8,
      aramaBeklemeDk: 4, aramaDeneme: 6      // arama sonucu için bekleme (dk) ve sonuçlanmazsa tekrar deneme sayısı
    };
  }
  function duzenle(t) {
    const v = varsayilan();
    t = Object.assign(v, t || {});
    t.botAyar = Object.assign(varsayilan().botAyar, t.botAyar || {});
    t.botAyarSarf = Object.assign(varsayilan().botAyarSarf, t.botAyarSarf || {});
    t.kalemler = (Array.isArray(t.kalemler) ? t.kalemler : []).map((k) => {
      const o = Object.assign(yeniKalemTaslak(), k, { gorev: null });
      o.tur = o.tur === 'sarf' ? 'sarf' : 'ilac';   // eski kayıtlar ilaç listesine aittir
      return o;
    });
    t.sonId = Math.max(t.sonId || 0, ...t.kalemler.map((k) => k.id || 0));
    return t;
  }
  function yeniKalemTaslak() {
    return {
      id: 0, tur: 'ilac', ad: '', jenerik: '', tasinir: '', barkod: '', miktar: '', notlar: '',
      tarandi: false, talepYapildi: false, durum: '', sayfa: 0, toplamSayfa: 0, teklif: 0, atlanan: 0,
      sonTeklifSayfa: 0, hastaneler: [], sonHata: '', guncel: '', yeniden: 0, ayar: {}, hataGecmisi: [], sekmeId: null, gorev: null
    };
  }
  function yukle() {
    try { return duzenle(JSON.parse(fs.readFileSync(DOSYA, 'utf8'))); } catch (e) {}
    try { return duzenle(JSON.parse(fs.readFileSync(DOSYA + '.bak', 'utf8'))); } catch (e) {}
    return duzenle(null);
  }
  let T = yukle();

  function diske(veri) {
    const metin = JSON.stringify(veri, (k, v) => (k === 'gorev' ? undefined : v), 2);
    fs.mkdirSync(path.dirname(DOSYA), { recursive: true });
    try { if (fs.existsSync(DOSYA)) fs.copyFileSync(DOSYA, DOSYA + '.bak'); } catch (e) {}
    const tmp = DOSYA + '.tmp';
    try { fs.writeFileSync(tmp, metin); fs.renameSync(tmp, DOSYA); } catch (e) { fs.writeFileSync(DOSYA, metin); }
  }
  function kaydetHemen() {
    clearTimeout(kayitT);
    try { diske(T); } catch (e) { ctx.dlog(null, 'HATA', 'takip.json yazılamadı: ' + e.message); }
  }
  function kaydet() { clearTimeout(kayitT); kayitT = setTimeout(kaydetHemen, 800); }
  app.on('before-quit', kaydetHemen);

  const kalem = (id) => T.kalemler.find((k) => k.id === id);
  const kalemSekme = (tabId) => T.kalemler.find((k) => k.sekmeId === tabId && k.sekmeId != null);
  const simdiYazi = () => new Date().toLocaleString('tr-TR');
  const aktifMi = (k) => !!(k.gorev && AKTIF_ASAMALAR.includes(k.gorev.asama));

  function botAyarKalem(k) {
    const o = Object.assign({}, k.tur === 'sarf' ? T.botAyarSarf : T.botAyar);
    Object.keys(k.ayar || {}).forEach((a) => {
      const v = k.ayar[a];
      if (typeof v === 'number' ? v > 0 : v === true || v === false) o[a] = v;
    });
    return o;
  }

  // ---------------- Sayfa içinde çalışan kodlar ----------------
  const R = 'ctl00_ContentPlaceHolder1_ASPxRoundPanelMain_';
  // tur 'ilac': Jenerik adı alanı doldurulur; tur 'sarf': Malzeme adı alanı (taşınır adı) doldurulur
  // mod 'barkod': Barkod No alanı doldurulur (diğer arama alanları temizlenir); mod 'ad': yukarıdaki alan
  function formKodu(deger, baslangic, tur, mod) {
    const alanAd = mod === 'barkod' ? 'ASPxTextBoxBarkodNo' : (tur === 'sarf' ? 'ASPxTextBoxMalzemeAdi' : 'ASPxTextBoxJenerikAdi');
    const digerAd = ['ASPxTextBoxJenerikAdi', 'ASPxTextBoxMalzemeAdi', 'ASPxTextBoxBarkodNo'].filter((a) => a !== alanAd);
    const etiket = mod === 'barkod' ? 'barkod no' : (tur === 'sarf' ? 'malzeme adı' : 'jenerik adı');
    return `(async function(){
      var R=${JSON.stringify(R)}, JEN=${JSON.stringify(deger)}, BAS=${JSON.stringify(String(baslangic))}, ALAN=${JSON.stringify(alanAd)}, DIGER=${JSON.stringify(digerAd)}, TUR=${JSON.stringify(tur === 'sarf' ? 'sarf' : 'ilac')};
      var bekle=function(ms){return new Promise(function(r){setTimeout(r,ms);});};
      var norm=function(s){return String(s||'').replace(/\\s+/g,' ').trim().toLocaleUpperCase('tr-TR');};
      var sonuc={ok:false,adim:'',il:'',jenerik:''};
      function ctl(n){try{var c=window.ASPxClientControl.GetControlCollection();return c.GetByName?c.GetByName(R+n):c.Get(R+n);}catch(e){return null;}}
      var ilIn=document.getElementById(R+'ASPxComboBoxIlList_I');
      var jIn=document.getElementById(R+ALAN+'_I');
      var ara=document.getElementById(R+'ASPxButtonAraSorgulama_I');
      if(!ilIn||!jIn||!ara){sonuc.adim='form elemanları bulunamadı';return sonuc;}
      var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      // Sayfa/kontroller meşgulken (callback) bekle
      async function bosta(){
        for(var q=0;q<40;q++){
          var busy=false;
          try{var p=window.Sys&&Sys.WebForms&&Sys.WebForms.PageRequestManager.getInstance();if(p&&p.get_isInAsyncPostBack())busy=true;}catch(e){}
          if(!busy)break;
          await bekle(250);
        }
      }
      // Malzeme türü: RB0 = İlaç (varsayılan), RB1 = Sarf
      var RBL='ASPxRadioButtonListMalzemeTuru';
      function rbSpan(n){return document.getElementById(R+RBL+'_RB'+n+'_I_D');}
      function rbSecili(n){var e=rbSpan(n);return !!e&&String(e.className).indexOf('RadioButtonChecked')>=0;}
      function rbSec(n){
        var rbl=ctl(RBL),ok=false;
        if(rbl&&rbl.SetSelectedIndex){try{rbl.SetSelectedIndex(n);ok=true;}catch(e){}}
        if(!ok||!rbSecili(n)){
          var sp=rbSpan(n);
          if(sp){['mousedown','mouseup','click'].forEach(function(t){sp.dispatchEvent(new MouseEvent(t,{bubbles:true,cancelable:true,view:window}));});}
        }
      }
      var hedefRb=TUR==='sarf'?1:0;
      if(TUR==='sarf'&&!rbSpan(1)){sonuc.adim='Sarf (malzeme türü) seçeneği bulunamadı';return sonuc;}
      if(rbSpan(hedefRb)&&!rbSecili(hedefRb)){
        rbSec(hedefRb);
        await bekle(900);
        await bosta();
        if(!rbSecili(hedefRb)){rbSec(hedefRb);await bekle(900);await bosta();}
        if(!rbSecili(hedefRb)){sonuc.adim=(TUR==='sarf'?'Sarf':'İlaç')+' malzeme türü seçilemedi';return sonuc;}
      }
      if(norm(ilIn.value)!=='TÜRKİYE'){
        var cb=ctl('ASPxComboBoxIlList'),tamam=false;
        if(cb){try{
          var n=cb.GetItemCount(),it=null;
          for(var i=0;i<n;i++){var x=cb.GetItem(i);var t=norm(x.text);if(t==='TÜRKİYE'||t==='TURKIYE'){it=x;break;}}
          if(it){cb.SetSelectedItem(it);tamam=true;}
        }catch(e){}}
        if(!tamam){ilIn.focus();setter.call(ilIn,'TÜRKİYE');ilIn.dispatchEvent(new Event('input',{bubbles:true}));ilIn.dispatchEvent(new Event('change',{bubbles:true}));}
        await bekle(1200);
      }
      sonuc.il=ilIn.value;
      var jt=ctl(ALAN);
      try{if(jt&&jt.SetText)jt.SetText(JEN);}catch(e){}
      setter.call(jIn,JEN);
      jIn.dispatchEvent(new Event('input',{bubbles:true}));
      jIn.dispatchEvent(new Event('change',{bubbles:true}));
      jIn.blur();
      // Diğer arama alanında eski değer kalmasın (jenerik <-> malzeme adı)
      DIGER.forEach(function(ad){
        var dIn=document.getElementById(R+ad+'_I');
        if(dIn&&dIn.value){
          try{var dt=ctl(ad);if(dt&&dt.SetText)dt.SetText('');}catch(e){}
          setter.call(dIn,'');dIn.dispatchEvent(new Event('input',{bubbles:true}));dIn.dispatchEvent(new Event('change',{bubbles:true}));
        }
      });
      await bekle(500);
      sonuc.jenerik=jIn.value;
      if(norm(sonuc.il)!=='TÜRKİYE'){sonuc.adim='il TÜRKİYE seçilemedi ('+sonuc.il+')';return sonuc;}
      if(jIn.value!==JEN){sonuc.adim=${JSON.stringify(etiket)}+' yazılamadı';return sonuc;}
      try{sessionStorage.setItem('oto_form_tikladi',BAS);}catch(e){}
      ara.click();
      sonuc.ok=true;sonuc.adim='Ara tıklandı';
      return sonuc;
    })()`;
  }
  const SONUC_SORGU = `(function(){
    var rows=document.querySelectorAll('tr[id*="ASPxGridViewStokFazlasi_DXDataRow"]').length;
    var busy=false;
    try{var p=window.Sys&&Sys.WebForms&&Sys.WebForms.PageRequestManager.getInstance();if(p&&p.get_isInAsyncPostBack())busy=true;}catch(e){}
    try{
      var e0=document.querySelector('[id*="ASPxGridViewStokFazlasi"]');
      if(e0){var ad=e0.id.split('ASPxGridViewStokFazlasi')[0]+'ASPxGridViewStokFazlasi';
        var c=window.ASPxClientControl.GetControlCollection();var g=c.GetByName?c.GetByName(ad):c.Get(ad);
        if(g&&g.InCallback&&g.InCallback())busy=true;}
    }catch(e){}
    return {satir:rows,hazir:document.readyState==='complete',busy:busy,
      grid:!!document.querySelector('[id*="ASPxGridViewStokFazlasi"]'),
      form:!!document.getElementById(${JSON.stringify(R + 'ASPxButtonAraSorgulama_I')}),
      marker:(function(){try{return sessionStorage.getItem('oto_form_tikladi');}catch(e){return null;}})()};
  })()`;

  // ---------------- Görev akışı ----------------
  function yeniGorev(hedef) {
    return { asama: 'form', hedef: Math.max(1, hedef || 1), yonlendirme: 0, formDeneme: 0, baslangic: Date.now() };
  }
  const aranan = (k) => (k.tur === 'sarf' ? str(k.tasinir) : str(k.jenerik));   // arama kutusuna yazılacak değer
  const barkodluMu = (k) => !!str(k.barkod);
  // Barkod girilmişse barkodla, değilse ad alanıyla aranır
  const aramaDegeri = (k) => (barkodluMu(k) ? str(k.barkod) : aranan(k));
  const turEtiket = (k) => (k.tur === 'sarf' ? 'Sarf' : 'İlaç');
  const alanEtiket = (k) => (k.tur === 'sarf' ? 'taşınır adı (Malzeme adı)' : 'jenerik adı');
  const sekmeAdi = (k) => str(k.ad) || aranan(k) || str(k.barkod) || 'Kalem ' + k.id;
  function durum(k, m) { k.durum = m; k.guncel = simdiYazi(); kaydet(); }

  async function ara(id, devam) {
    const k = kalem(id);
    if (!k) return { ok: false, hata: 'Kalem bulunamadı' };
    if (!aramaDegeri(k)) return { ok: false, hata: k.tur === 'sarf' ? 'Önce taşınır adını (Malzeme adı) ya da barkodu yaz' : 'Önce jenerik adını ya da barkodu yaz' };
    const cfg = ctx.getCfg();
    const hedef = devam ? Math.max(1, k.sayfa || 1) : 1;
    if (!devam) {
      Object.assign(k, { tarandi: false, talepYapildi: false, sayfa: 0, toplamSayfa: 0, teklif: 0, atlanan: 0, sonTeklifSayfa: 0, hastaneler: [], sonHata: '', yeniden: 0, hataGecmisi: [] });
    }
    let tab = k.sekmeId != null ? ctx.tabBul(k.sekmeId) : null;
    const gorev = yeniGorev(hedef);
    if (!tab) {
      tab = { id: cfg.nextId++, name: sekmeAdi(k), url: TARAMA_URL, zoom: 1 };
      cfg.tabs.push(tab);
      k.sekmeId = tab.id;
      k.gorev = gorev;
      ctx.viewOlustur(tab);
    } else {
      k.sekmeId = tab.id;
      k.gorev = gorev;
      tab.name = sekmeAdi(k) || tab.name;
      tab.url = TARAMA_URL;
      const v = ctx.views[tab.id];
      if (v) {
        try {
          await v.webContents.executeJavaScript(
            "try{sessionStorage.removeItem('oto_form_tikladi');sessionStorage.removeItem('oto_gorev');sessionStorage.removeItem('oto_durum_v42');" +
            (devam ? '' : "localStorage.removeItem('oto_hastane_kalici');") + '}catch(e){}'
          );
        } catch (e) {}
        v.webContents.loadURL(TARAMA_URL);
      } else {
        ctx.viewOlustur(tab);
      }
    }
    durum(k, devam && hedef > 1 ? `Sekme açıldı, ${hedef}. sayfadan devam edilecek...` : 'Sekme açıldı, giriş ve arama bekleniyor...');
    cfg.active = tab.id;
    ctx.cfgKaydet(); ctx.layout(); ctx.push();
    const w = ctx.getWin();
    if (w && !w.isDestroyed()) { w.show(); w.focus(); }
    ctx.dlog(tab.id, 'TAKİP', `"${k.ad}" araması başlatıldı (${turEtiket(k)} - ${barkodluMu(k) ? 'barkod' : alanEtiket(k)}: ${aramaDegeri(k)}, hedef sayfa ${hedef})`);
    return { ok: true };
  }

  function hataDurumu(k, mesaj) {
    if (k.gorev) k.gorev.asama = 'hata';
    k.sonHata = mesaj;
    durum(k, 'Hata: ' + mesaj);
  }

  async function sayfaYuklendi(tab, wc) {
    const k = kalemSekme(tab.id);
    if (!k || !k.gorev) return;
    const g = k.gorev;
    if (!AKTIF_ASAMALAR.includes(g.asama)) return;
    if (g.asama === 'yenidenArama') return;   // tekrar arama için bekleniyor
    let url = '';
    try { url = wc.getURL(); } catch (e) {}
    const talepci = /TalepciSorgulama\.aspx/i.test(url);

    if (!talepci) {
      if (g.asama === 'bot') {
        // Bot çalışırken ana ekrana / başka sayfaya atıldık
        const o = { neden: 'Arama sayfasından çıkıldı (ana ekrana atılmış olabilir): ' + url, sayfa: k.sayfa, toplam: k.toplamSayfa, sonTeklifSayfa: k.sonTeklifSayfa, teklif: k.teklif, atlanan: k.atlanan, log: [] };
        masaustuLog(tab, k, o);
        hataDonusu(k, tab, o.neden);
        return;
      }
      if (g.asama === 'sonuc') {
        // Arama sonrası başka sayfaya yönlendirildik (oturum düşmüş olabilir): girişten sonra aramayı yeniden yap
        g.asama = 'form'; g.formDeneme = 0; g.baslangic = Date.now(); g.yanitGeldi = 0; g.sonucMesgul = false; g.formMesgul = false;
        ctx.dlog(tab.id, 'TAKİP', 'arama sonrası başka sayfaya yönlendirildi, arama yeniden yapılacak: ' + url);
      }
      let sifre = false;
      try { sifre = await wc.executeJavaScript("!!document.querySelector('input[type=password]')"); } catch (e) {}
      if (sifre) {
        durum(k, 'Giriş yapılıyor...');
        if (!ctx.getCfg().giris.auto) { try { await ctx.loginDene(tab.id, true); } catch (e) {} }
        return;
      }
      g.yonlendirme++;
      if (g.yonlendirme > 6) { hataDurumu(k, 'Arama sayfasına ulaşılamadı (' + url + ')'); return; }
      durum(k, 'Arama sayfasına gidiliyor...');
      wc.loadURL(TARAMA_URL);
      return;
    }
    if (g.asama === 'form') formAdimi(k, tab, wc);
    else {
      if (g.asama === 'sonuc') g.yanitGeldi = (g.yanitGeldi || 0) + 1;   // arama sonrası sayfa yüklendi = site yanıt verdi
      sonucAdimi(k, tab, wc);
    }
  }

  async function formAdimi(k, tab, wc) {
    const g = k.gorev;
    if (!g || g.formMesgul) return;
    g.formMesgul = true;
    try {
      // Ara daha önce tıklandıysa (sayfa yeniden yüklendi) tekrar arama yapma
      let marker = null;
      try { marker = await wc.executeJavaScript("sessionStorage.getItem('oto_form_tikladi')"); } catch (e) {}
      if (marker && String(marker) === String(g.baslangic)) {
        g.asama = 'sonuc';
        g.yanitGeldi = (g.yanitGeldi || 0) + 1;
        g.formMesgul = false;
        sonucAdimi(k, tab, wc);
        return;
      }
      g.formDeneme++;
      if (g.formDeneme > 10) { hataDurumu(k, 'Form doldurulamadı (10 deneme)'); return; }
      durum(k, `Form dolduruluyor (${k.tur === 'sarf' ? 'Sarf' : 'İlaç'}, il: TÜRKİYE, ${barkodluMu(k) ? 'barkod' : (k.tur === 'sarf' ? 'malzeme adı' : 'jenerik')}: ${aramaDegeri(k)})...`);
      await bekle(1500);       // DevExpress kontrollerinin hazır olması için
      let s = null;
      try { s = await wc.executeJavaScript(formKodu(aramaDegeri(k), g.baslangic, k.tur, barkodluMu(k) ? 'barkod' : 'ad')); }
      catch (e) {
        // Sayfa yeniden yüklenmiş olabilir; yeni yüklemede tekrar denenecek
        ctx.dlog(tab.id, 'TAKİP', 'form betiği kesildi: ' + ctx.kisalt(e && e.message));
        return;
      }
      if (s && s.ok) {
        g.asama = 'sonuc';
        durum(k, 'Arama yapıldı, sonuç bekleniyor...');
        g.formMesgul = false;
        sonucAdimi(k, tab, wc);
        return;
      }
      ctx.dlog(tab.id, 'TAKİP', 'form adımı tamamlanamadı: ' + (s && s.adim));
      g.formMesgul = false;
      setTimeout(() => { if (k.gorev === g && g.asama === 'form') formAdimi(k, tab, wc); }, 3000);
    } finally {
      if (k.gorev === g) g.formMesgul = false;
    }
  }

  const dkSn = (ms) => { const sn = Math.round(ms / 1000); return Math.floor(sn / 60) + ' dk ' + (sn % 60) + ' sn'; };

  // Arama sonuçlanmadı / başlamadı / sayfa hata verdi: bir süre bekleyip aramayı yeniden başlat
  function aramaYenile(k, tab, sebep) {
    const g = k.gorev;
    if (!g) return;
    g.aramaDeneme = (g.aramaDeneme || 0) + 1;
    const azami = Math.max(0, Number(T.aramaDeneme) || 0);
    if (g.aramaDeneme > azami) {
      const neden = `Arama ${azami} denemede sonuçlanmadı (${sebep}) - site yanıt vermiyor`;
      hataDurumu(k, neden);
      masaustuLog(tab, k, { neden, sayfa: 0, toplam: 0, sonTeklifSayfa: k.sonTeklifSayfa, teklif: k.teklif, atlanan: k.atlanan, log: [] });
      return;
    }
    const bekleSn = Math.min(120, 30 * g.aramaDeneme);
    g.asama = 'yenidenArama';
    durum(k, `Arama sonuçlanmadı (${sebep}). ${bekleSn} sn sonra tekrar aranacak (${g.aramaDeneme}/${azami})`);
    ctx.dlog(tab.id, 'TAKİP', `"${k.ad}" arama sonuçlanmadı (${sebep}), ${bekleSn} sn sonra tekrar (${g.aramaDeneme}/${azami})`);
    setTimeout(() => {
      if (k.gorev !== g || g.asama !== 'yenidenArama') return;
      const v = ctx.views[tab.id];
      if (!v) return;
      Object.assign(g, { asama: 'form', formDeneme: 0, formMesgul: false, sonucMesgul: false, yanitGeldi: 0, yonlendirme: 0, baslangic: Date.now() });
      durum(k, `Arama yeniden başlatılıyor (${g.aramaDeneme}/${azami})...`);
      try { v.webContents.executeJavaScript("try{sessionStorage.removeItem('oto_form_tikladi')}catch(e){}").catch(() => {}); } catch (e) {}
      try { v.webContents.loadURL(TARAMA_URL); } catch (e) {}
    }, bekleSn * 1000);
  }

  async function sonucAdimi(k, tab, wc) {
    const g = k.gorev;
    if (!g || g.sonucMesgul) return;
    g.sonucMesgul = true;
    try {
      const t0 = Date.now();
      const bekleMs = Math.max(1, Number(T.aramaBeklemeDk) || 4) * 60000;
      let sifir = 0, mesguldu = false, sonuc = '';
      durum(k, 'Arama sonucu bekleniyor...');
      while (true) {
        if (k.gorev !== g || g.asama !== 'sonuc') return;
        if (!ctx.views[tab.id] || wc.isDestroyed()) return;
        const gecen = Date.now() - t0;
        if (gecen > bekleMs) { sonuc = 'zaman'; break; }
        let yukleniyor = false;
        try { yukleniyor = !!wc.isLoading(); } catch (e) {}
        if (yukleniyor) mesguldu = true;
        let d = null;
        try { d = await wc.executeJavaScript(SONUC_SORGU); } catch (e) { mesguldu = true; }
        let bekliyor = yukleniyor;
        if (d) {
          if (d.busy) mesguldu = true;
          bekliyor = yukleniyor || d.busy || !d.hazir;
          if (d.satir > 0 && !bekliyor) { sonuc = 'var'; break; }
          // "Boş sonuç" kararı için kanıt şart: site yanıt verdi (sayfa yeniden yüklendi ya da yükleme/callback görüldü ve bitti)
          const kanit = (g.yanitGeldi || 0) > 0 || mesguldu;
          const bos = !bekliyor && d.satir === 0 && String(d.marker) === String(g.baslangic);
          if (bos && kanit) {
            sifir++;
            if (sifir >= 3) { sonuc = d.grid ? 'yok' : 'hata'; break; }
          } else sifir = 0;
          if (bos && !kanit && gecen > 75000) { sonuc = 'baslamadi'; break; }   // ne yükleme ne yanıt: arama hiç başlamamış
        }
        durum(k, bekliyor ? `Arama sonucu bekleniyor, site henüz yanıt vermedi (${dkSn(gecen)} / en fazla ${T.aramaBeklemeDk} dk)` : 'Arama sonucu bekleniyor...');
        await bekle(1500);
      }
      if (sonuc === 'yok') {
        k.tarandi = true; g.asama = 'bitti';
        durum(k, 'Tarandı: teklif edilecek stok bulunamadı (site yanıtı alındı, sonuç boş)');
        return;
      }
      if (sonuc !== 'var') {
        const sebep = { zaman: `site ${T.aramaBeklemeDk} dk yanıt vermedi`, baslamadi: 'arama başlamadı', hata: 'sonuç sayfası hata verdi' }[sonuc];
        aramaYenile(k, tab, sebep);
        return;
      }

      k.tarandi = true;
      g.asama = 'bot';
      durum(k, 'Teklifler bulundu, bot başlatılıyor...');
      const gorev = {
        baslat: true, ad: k.ad, hedef: g.hedef, hastaneler: k.hastaneler, teklifOnce: k.teklif,
        sonTeklifSayfa: k.sonTeklifSayfa, ay: botAyarKalem(k)
      };
      const kod = "sessionStorage.setItem('oto_gorev'," + JSON.stringify(JSON.stringify(gorev)) +
        ");(window.__otoGorevKontrol?(window.__otoGorevKontrol(),'ok'):'yok')";
      let r = 'yok';
      try { r = await wc.executeJavaScript(kod); } catch (e) {}
      if (r !== 'ok') {
        // Script henüz enjekte edilmemiş (grid sonradan geldi): yeniden enjekte et
        try { await ctx.scriptEnjekte(wc, tab, true); } catch (e) {}
        await bekle(2500);
        try { await wc.executeJavaScript('window.__otoGorevKontrol&&window.__otoGorevKontrol()'); } catch (e) {}
      }
    } finally {
      if (k.gorev === g) g.sonucMesgul = false;
    }
  }

  // ---------------- Script'ten gelen bildirimler ----------------
  function komut(tab, metin) {
    let o = null;
    try { o = JSON.parse(metin); } catch (e) { return; }
    if (!o || !o.tip) return;
    const k = kalemSekme(tab.id);
    if (k) {
      if (o.sayfa) k.sayfa = o.sayfa;
      if (o.toplam) k.toplamSayfa = o.toplam;
      if (typeof o.teklif === 'number') k.teklif = o.teklif;
      if (typeof o.atlanan === 'number') k.atlanan = o.atlanan;
      if (o.sonTeklifSayfa) k.sonTeklifSayfa = o.sonTeklifSayfa;
    }
    if (o.tip === 'teklif' && k) {
      if (o.hastane && !k.hastaneler.includes(o.hastane)) k.hastaneler.push(o.hastane);
      k.yeniden = 0;      // ilerleme var: ardışık yeniden başlatma sayacı sıfırlanır
      durum(k, `Çalışıyor: ${k.sayfa}/${k.toplamSayfa || '?'}. sayfa, ${k.teklif} teklif`);
    } else if (o.tip === 'ilerleme' && k) {
      durum(k, `Çalışıyor: ${k.sayfa}/${k.toplamSayfa || '?'}. sayfa, ${k.teklif} teklif`);
    } else if (o.tip === 'hata') {
      masaustuLog(tab, k, o);
      if (k) { k.sonHata = o.neden || ''; durum(k, `Hata (toparlanıyor): ${k.sayfa}/${k.toplamSayfa || '?'}. sayfa - ${ctx.kisalt(o.neden, 80)}`); }
    } else if (o.tip === 'bitti') {
      if (o.hata) masaustuLog(tab, k, o);
      if (!k || !k.gorev) return;
      if (o.tamam) {
        k.gorev.asama = 'bitti';
        if (o.tumSayfalar && (!k.toplamSayfa || k.sayfa >= k.toplamSayfa)) {
          k.talepYapildi = true;
          durum(k, `Tamamlandı (tüm sayfalar) - ${k.teklif} teklif`);
        } else {
          // Limit dolduğu için durdu: tüm sayfalar bitmedi, Talep ✓ konmaz; ↪ ile devam edilebilir
          durum(k, `Durdu: ${o.neden} (${k.sayfa}/${k.toplamSayfa || '?'}. sayfa)`);
        }
      } else if (o.kullanici) {
        k.gorev.asama = 'durduruldu';
        durum(k, `Durduruldu (${k.sayfa}/${k.toplamSayfa || '?'}. sayfada)`);
      } else {
        k.sonHata = o.neden || '';
        hataDonusu(k, tab, o.neden || 'bilinmeyen hata');
      }
    }
  }

  // Hata sonrası: sekmeyi kapatıp yeniden aç, aramayı yap, kaldığı sayfaya git
  function hataDonusu(k, tab, neden) {
    if (!T.otoYeniden || k.yeniden >= T.maxYeniden) {
      hataDurumu(k, `${neden} (otomatik yeniden başlatma ${T.otoYeniden ? 'hakkı bitti' : 'kapalı'}) - ${k.sayfa}/${k.toplamSayfa || '?'}. sayfada kaldı`);
      return;
    }
    k.yeniden++;
    const hedef = Math.max(1, k.sayfa || 1);
    const g = k.gorev;
    if (g) g.asama = 'bekleme';
    durum(k, `Hata: ${ctx.kisalt(neden, 70)} | ${YENIDEN_BEKLEME / 1000} sn sonra yeniden başlatılacak (${k.yeniden}/${T.maxYeniden}), ${hedef}/${k.toplamSayfa || '?'}. sayfadan devam`);
    setTimeout(() => {
      if (k.gorev !== g || (g && g.asama !== 'bekleme')) return;
      sekmeYenile(k, hedef);
    }, YENIDEN_BEKLEME);
  }
  function sekmeYenile(k, hedef) {
    const tab = k.sekmeId != null ? ctx.tabBul(k.sekmeId) : null;
    if (!tab) { hataDurumu(k, 'Sekme bulunamadı'); return; }
    ctx.viewKaldir(tab.id);
    tab.url = TARAMA_URL;
    k.gorev = yeniGorev(hedef);
    durum(k, `Sekme yeniden açıldı, ${hedef}. sayfaya gidilecek...`);
    ctx.dlog(tab.id, 'TAKİP', `"${k.ad}" sekmesi yeniden açıldı, hedef sayfa ${hedef}`);
    ctx.viewOlustur(tab);
    ctx.layout(); ctx.push();
  }
  function cokme(tab) {
    const k = kalemSekme(tab.id);
    if (!k || !aktifMi(k)) return;
    const o = { neden: 'Sekme süreci çöktü', sayfa: k.sayfa, toplam: k.toplamSayfa, sonTeklifSayfa: k.sonTeklifSayfa, teklif: k.teklif, atlanan: k.atlanan, log: [] };
    masaustuLog(tab, k, o);
    hataDonusu(k, tab, o.neden);
  }
  function sekmeKapandi(id) {
    const k = kalemSekme(id);
    if (!k) return;
    k.sekmeId = null; k.gorev = null;
    durum(k, 'Sekme kapatıldı');
  }

  // ---------------- Masaüstü hata logu ----------------
  // Her sekme (kalem) için tek dosya; her hata aynı dosyayı günceller, üstte son durum, altta hata geçmişi.
  const gecmisBellek = {};   // takip listesi dışı sekmeler için
  function dosyaAdi(ad) {
    return 'StokOto-HATA-' + String(ad || 'sekme').replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 40) + '.txt';
  }
  async function masaustuLog(tab, k, o) {
    try {
      const masa = app.getPath('desktop');
      const ad = k ? sekmeAdi(k) : (tab.name || 'sekme');
      const yol = path.join(masa, dosyaAdi(ad));
      const toplam = o.toplam || (k && k.toplamSayfa) || '?';
      const sonSayfa = o.sonTeklifSayfa ? `${o.sonTeklifSayfa} / ${toplam}` : 'henüz hiç teklif atılmadı';

      // hata geçmişi
      const gecmis = k ? k.hataGecmisi : (gecmisBellek[tab.id] = gecmisBellek[tab.id] || []);
      gecmis.push({ zaman: simdiYazi(), neden: o.neden || '-', sayfa: o.sayfa || 0, toplam, sonTeklifSayfa: o.sonTeklifSayfa || 0, teklif: o.teklif || 0 });
      while (gecmis.length > 30) gecmis.shift();
      if (k) kaydet();

      const ayarYazi = k ? (() => {
        const a = botAyarKalem(k);
        return `yüzde ${a.yuzde}, min ${a.min}, max ${a.max}, adım ${a.adim}, miad ${a.gun} gün, aynı hastaneye tekrar atma ${a.hastaneTek ? 'evet' : 'hayır'}`;
      })() : '';
      const baslik = [
        '=== STOK OTO HATA RAPORU ===',
        k ? `ARANAN KALEM: ${k.ad || '-'}` : `SEKME: ${ad}`,
        k ? `Tür: ${turEtiket(k)} | ${barkodluMu(k) ? 'Barkod No (barkodla aranıyor)' : (k.tur === 'sarf' ? 'Taşınır adı (Malzeme adı)' : 'Jenerik adı')}: ${aramaDegeri(k) || '-'} | İstenen miktar: ${k.miktar || '-'}` : '',
        k ? `Bot ayarları: ${ayarYazi}` : '',
        'Son güncelleme: ' + simdiYazi(),
        '',
        'SON HATA: ' + (o.neden || '-'),
        `SON TEKLİF ATILAN SAYFA${k && k.ad ? ' (' + k.ad + ')' : ''}: ${sonSayfa}`,
        `Hatanın olduğu sayfa: ${o.sayfa || '?'} / ${toplam}`,
        `Toplam teklif: ${o.teklif || 0}, atlanan: ${o.atlanan || 0}`,
        k ? `Otomatik yeniden başlatma: ${k.yeniden}/${T.maxYeniden} (${T.otoYeniden ? 'açık' : 'kapalı'})` : '',
        '',
        '--- Hata geçmişi (en yeni en üstte) ---'
      ].filter((x) => x !== '' || true);
      const gecmisSatir = gecmis.slice().reverse().map((g, i) =>
        `${i + 1}) ${g.zaman} | ${g.neden} | sayfa ${g.sayfa || '?'}/${g.toplam}, son teklif sayfası ${g.sonTeklifSayfa || '-'}, teklif ${g.teklif}`);
      const govde = (o.log && o.log.length ? o.log : ['(bu hatada script kaydı alınamadı)']).join('\r\n');
      let rapor = '';
      try {
        const r = await Promise.race([Promise.resolve(ctx.rapor()), bekle(4000).then(() => '(rapor 4 sn içinde alınamadı)')]);
        rapor = '\r\n\r\n--- Uygulama (debug) kayıtları ---\r\n' + r;
      } catch (e) {}
      const metin = baslik.concat(gecmisSatir, ['', '--- Bot kayıtları (son hatadaki son satırlar) ---']).join('\r\n') + '\r\n' + govde + rapor;
      fs.writeFileSync(yol, '\uFEFF' + metin, 'utf8');
      ctx.dlog(tab.id, 'HATA-LOG', 'masaüstüne kaydedildi: ' + yol);
    } catch (e) {
      ctx.dlog(tab.id, 'HATA', 'masaüstü logu yazılamadı: ' + (e && e.message));
    }
  }

  // ---------------- Excel ----------------
  function sayiMi(v) {
    const t = str(v).replace(',', '.');
    return t !== '' && /^-?\d+(\.\d+)?$/.test(t) ? Number(t) : str(v);
  }
  // Excel: 1. sayfa kullanıcının şablonuyla aynı ("Stok İhtiyaç": KALEM ADI | JENERİK ADI | TAŞINIR ADI | İHTİYAÇ MİKTARI),
  // 2. sayfa ayrıntılı takip durumu. İçe aktarmada sadece 1. sayfa okunur.
  const N = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().toLocaleUpperCase('tr-TR');
  async function excelAl(tur, pen) {
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    const liste = T.kalemler.filter((k) => k.tur === tur);
    // Şablon 4 sütundur; barkodu olan kalem varsa 5. sütun olarak BARKOD NO eklenir (yoksa şablon birebir aynı kalır)
    const barkodlu = liste.some((k) => str(k.barkod));
    const ihtiyac = [['KALEM ADI', 'JENERİK ADI', 'TAŞINIR ADI', 'İHTİYAÇ MİKTARI'].concat(barkodlu ? ['BARKOD NO'] : [])];
    liste.forEach((k) => ihtiyac.push([k.ad, str(k.jenerik), str(k.tasinir), sayiMi(k.miktar)].concat(barkodlu ? [str(k.barkod)] : [])));
    const durumSat = [['No', 'Kalem Adı', 'Aranan (' + (tur === 'sarf' ? 'Taşınır / Malzeme adı' : 'Jenerik adı') + ')', 'Barkod', 'Miktar', 'Stok Koordinasyon Tarandı', 'Talep Yapıldı', 'Sayfa', 'Teklif Sayısı', 'Atlanan', 'Son Teklif Sayfası', 'Durum', 'Son Hata', 'Son Güncelleme']];
    liste.forEach((k, i) => durumSat.push([
      i + 1, k.ad, aranan(k), str(k.barkod), sayiMi(k.miktar), k.tarandi ? '✓' : '', k.talepYapildi ? '✓' : '',
      k.toplamSayfa ? `${k.sayfa}/${k.toplamSayfa}` : '', k.teklif, k.atlanan, k.sonTeklifSayfa || '', k.durum, k.sonHata, k.guncel
    ]));
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const r = await dialog.showSaveDialog(pen, {
      title: turAdi(tur) + ' listesini Excel olarak kaydet',
      defaultPath: path.join(app.getPath('desktop'), `StokTakip-${tur === 'sarf' ? 'Sarf' : 'Ilac'}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.xlsx`),
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, iptal: true };
    try {
      fs.writeFileSync(r.filePath, ctx.xlsxOlustur([
        { ad: 'Stok İhtiyaç', satirlar: ihtiyac, genislik: [36, 30, 30, 18].concat(barkodlu ? [22] : []) },
        { ad: 'Takip Durumu', satirlar: durumSat, genislik: [5, 28, 34, 18, 10, 16, 14, 10, 12, 10, 14, 44, 44, 20] }
      ]));
      try { shell.showItemInFolder(r.filePath); } catch (e) {}
      return { ok: true, yol: r.filePath };
    } catch (e) { return { ok: false, hata: e.message }; }
  }

  // Boş şablon (sadece başlık satırı): doldurup "Excel'den içe aktar" ile yüklenir
  async function sablonIndir(pen) {
    const r = await dialog.showSaveDialog(pen, {
      title: 'Şablonu kaydet',
      defaultPath: path.join(app.getPath('desktop'), 'StokTakip-sablon.xlsx'),
      filters: [{ name: 'Excel', extensions: ['xlsx'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, iptal: true };
    try {
      fs.writeFileSync(r.filePath, ctx.xlsxOlustur([
        { ad: 'Stok İhtiyaç', satirlar: [['KALEM ADI', 'JENERİK ADI', 'TAŞINIR ADI', 'İHTİYAÇ MİKTARI']], genislik: [36, 30, 30, 18] }
      ]));
      try { shell.showItemInFolder(r.filePath); } catch (e) {}
      return { ok: true, yol: r.filePath };
    } catch (e) { return { ok: false, hata: e.message }; }
  }

  function miktarMetni(v) {
    if (v == null) return '';
    if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000).replace('.', ',');
    return str(v);
  }
  async function excelYukle(tur, pen) {
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    const r = await dialog.showOpenDialog(pen, {
      title: turAdi(tur) + ' için Excel dosyasını seç (KALEM ADI | JENERİK ADI | TAŞINIR ADI | İHTİYAÇ MİKTARI)', defaultPath: app.getPath('desktop'),
      filters: [{ name: 'Excel', extensions: ['xlsx'] }], properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, iptal: true };
    let tablo = null;
    try { tablo = ctx.xlsxOku(fs.readFileSync(r.filePaths[0])); } catch (e) { return { ok: false, hata: 'Excel okunamadı: ' + e.message }; }
    const satirlar = tablo.satirlar;
    let bas = satirlar.findIndex((s) => (s || []).some((c) => N(c) === 'KALEM ADI'));
    const kol = { ad: 0, jenerik: 1, tasinir: 2, miktar: 3, barkod: -1 };
    if (bas >= 0) {
      satirlar[bas].forEach((c, i) => {
        const n = N(c);
        if (n === 'KALEM ADI') kol.ad = i;
        else if (n === 'JENERİK ADI') kol.jenerik = i;
        else if (n === 'TAŞINIR ADI') kol.tasinir = i;
        else if (n.includes('MİKTAR')) kol.miktar = i;
        else if (n === 'BARKOD NO' || n === 'BARKOD') kol.barkod = i;
      });
    } else bas = 0;
    const yeniler = [];
    satirlar.slice(bas + 1).forEach((s) => {
      s = s || [];
      const jen = str(s[kol.jenerik]), tas = str(s[kol.tasinir]);
      // İlaç listesinde arama anahtarı JENERİK ADI, sarf listesinde TAŞINIR ADI (boşsa diğeri yedek olarak kullanılır)
      const bar = kol.barkod >= 0 ? miktarMetni(s[kol.barkod]) : '';
      const o = { ad: str(s[kol.ad]), jenerik: jen, tasinir: tas, miktar: miktarMetni(s[kol.miktar]), barkod: bar };
      if (tur === 'sarf' && !o.tasinir) o.tasinir = jen;
      if (tur === 'ilac' && !o.jenerik) o.jenerik = tas;
      if (!o.ad && !o.jenerik && !o.tasinir && !o.miktar && !o.barkod) return;
      if (!o.ad) o.ad = (tur === 'sarf' ? o.tasinir : o.jenerik) || o.barkod;
      yeniler.push(o);
    });
    if (!yeniler.length) return { ok: false, hata: 'Dosyada içe aktarılacak satır bulunamadı (başlıklar: KALEM ADI, JENERİK ADI, TAŞINIR ADI, İHTİYAÇ MİKTARI)' };

    const sec = await dialog.showMessageBox(pen, {
      type: 'question', title: turAdi(tur) + ' - Excel içe aktar', buttons: ['Mevcut listeyle birleştir', 'Listeyi tamamen değiştir', 'Vazgeç'], defaultId: 0, cancelId: 2,
      message: `${yeniler.length} kalem bulundu (sayfa: ${tablo.sayfa}). Bunlar ${turAdi(tur)} listesine aktarılacak.`,
      detail: 'Birleştir: aynı kalem adı varsa jenerik / taşınır adı ve miktar güncellenir (ilerleme ve tikler korunur), yeni kalemler eklenir.\nDeğiştir: bu listedeki (' + turAdi(tur) + ') kalemler ve ilerlemeleri silinip Excel\'deki liste kurulur. Diğer liste etkilenmez.'
    });
    if (sec.response === 2) return { ok: false, iptal: true };
    let eklenen = 0, guncellenen = 0;
    if (sec.response === 1) {
      T.kalemler.filter((k) => k.tur === tur).forEach((k) => { botuDurdur(k); sekmeyiKapat(k); });
      T.kalemler = T.kalemler.filter((k) => k.tur !== tur);
    }
    yeniler.forEach((o) => {
      const var_ = T.kalemler.find((k) => k.tur === tur && N(k.ad) === N(o.ad));
      if (var_) {
        if (o.jenerik) var_.jenerik = o.jenerik;
        if (o.tasinir) var_.tasinir = o.tasinir;
        if (o.barkod) var_.barkod = o.barkod;
        if (o.miktar !== '') var_.miktar = o.miktar;
        guncellenen++;
      } else {
        T.kalemler.push(Object.assign(yeniKalemTaslak(), { id: ++T.sonId, tur }, o));
        eklenen++;
      }
    });
    kaydetHemen();
    return { ok: true, eklenen, guncellenen };
  }

  // ---------------- Yedek ----------------
  async function yedekAl(pen) {
    const cfg = ctx.getCfg();
    const sec = await dialog.showMessageBox(pen, {
      type: 'question', title: 'Yedek', buttons: ['Parolasız yedekle', 'Parolayla yedekle', 'Vazgeç'], defaultId: 0, cancelId: 2,
      message: 'Giriş parolası yedeğe eklensin mi?',
      detail: 'Parolalı yedekte parola düz yazı olarak dosyaya yazılır. Dosyayı e-postayla kendine gönderiyorsan parolasız yedeği tercih et; evdeki bilgisayarda parolayı bir kere yeniden girersin.'
    });
    if (sec.response === 2) return { ok: false, iptal: true };
    const veri = {
      tur: 'StokOtoYedek', surum: 1, tarih: new Date().toISOString(), uygulama: app.getVersion(),
      cfg: { nextId: cfg.nextId, active: cfg.active, tabs: cfg.tabs.map((t) => ({ id: t.id, name: t.name, url: t.url, zoom: t.zoom })), ayar: cfg.ayar },
      giris: { user: cfg.giris.user, auto: !!cfg.giris.auto, parolaMetni: sec.response === 1 ? ctx.coz(cfg.giris.pass) : null },
      takip: JSON.parse(JSON.stringify(T, (k, v) => (k === 'gorev' ? undefined : v))),
      scriptler: {
        stok: fs.existsSync(ctx.dosyaYolu('stok')) ? ctx.scriptOku('stok') : null,
        silme: fs.existsSync(ctx.dosyaYolu('silme')) ? ctx.scriptOku('silme') : null
      }
    };
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    const r = await dialog.showSaveDialog(pen, {
      title: 'Yedeği kaydet',
      defaultPath: path.join(app.getPath('desktop'), `StokOto-Yedek-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.json`),
      filters: [{ name: 'Stok Oto Yedek', extensions: ['json'] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, iptal: true };
    try {
      fs.writeFileSync(r.filePath, JSON.stringify(veri, null, 2), 'utf8');
      try { shell.showItemInFolder(r.filePath); } catch (e) {}
      return { ok: true, yol: r.filePath };
    } catch (e) { return { ok: false, hata: e.message }; }
  }
  async function yedekYukle(pen) {
    const r = await dialog.showOpenDialog(pen, {
      title: 'Yedek dosyasını seç', defaultPath: app.getPath('desktop'),
      filters: [{ name: 'Stok Oto Yedek', extensions: ['json'] }], properties: ['openFile']
    });
    if (r.canceled || !r.filePaths.length) return { ok: false, iptal: true };
    let y = null;
    try { y = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8')); } catch (e) { return { ok: false, hata: 'Dosya okunamadı: ' + e.message }; }
    if (!y || y.tur !== 'StokOtoYedek' || !y.cfg || !Array.isArray(y.cfg.tabs)) return { ok: false, hata: 'Bu bir Stok Oto yedek dosyası değil' };
    const onay = await dialog.showMessageBox(pen, {
      type: 'warning', title: 'Yedekten yükle', buttons: ['Yükle', 'Vazgeç'], defaultId: 1, cancelId: 1,
      message: 'Mevcut sekmeler, takip listesi ve ayarlar yedektekiyle değiştirilecek.',
      detail: `Yedek tarihi: ${y.tarih || '-'}\nSekme sayısı: ${y.cfg.tabs.length}\nKalem sayısı: ${(y.takip && y.takip.kalemler || []).length}`
    });
    if (onay.response !== 0) return { ok: false, iptal: true };
    try {
      const cfg = ctx.getCfg();
      const yeni = {
        nextId: y.cfg.nextId, active: y.cfg.active, tabs: y.cfg.tabs, ayar: y.cfg.ayar,
        giris: {
          user: (y.giris && y.giris.user) || '', auto: !!(y.giris && y.giris.auto),
          pass: y.giris && y.giris.parolaMetni ? ctx.sifrele(y.giris.parolaMetni) : cfg.giris.pass
        }
      };
      ctx.cfgDegistir(yeni);
      T = duzenle(y.takip);
      kaydetHemen();
      if (y.scriptler) {
        ['stok', 'silme'].forEach((h) => {
          if (y.scriptler[h]) { fs.mkdirSync(path.dirname(ctx.dosyaYolu(h)), { recursive: true }); fs.writeFileSync(ctx.dosyaYolu(h), y.scriptler[h], 'utf8'); }
        });
      }
      return { ok: true, parola: !!(y.giris && y.giris.parolaMetni) };
    } catch (e) { return { ok: false, hata: e.message }; }
  }

  // ---------------- Pencere + IPC ----------------
  function pencereAc(tur) {
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    const mevcut = pencereler[tur];
    if (mevcut && !mevcut.isDestroyed()) { mevcut.show(); mevcut.focus(); return; }
    const p = new BrowserWindow({
      width: 1260, height: 780, title: turAdi(tur) + ' Takip', autoHideMenuBar: true, backgroundColor: '#f4f5f7',
      webPreferences: { preload: path.join(__dirname, 'preload.js') }
    });
    pencereler[tur] = p;
    p.removeMenu();
    p.loadFile(path.join(__dirname, 'takip.html'), { query: { tur } });
    const w = ctx.getWin();
    if (w) w.once('closed', () => { try { if (!p.isDestroyed()) p.destroy(); } catch (e) {} });
  }
  ipcMain.on('takip', (e, tur) => pencereAc(tur));

  ipcMain.handle('takip:oku', (e, tur) => {
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    return {
      tur,
      kalemler: T.kalemler.filter((k) => k.tur === tur).map((k) => Object.assign({}, k, { gorev: null, aktif: aktifMi(k), asama: (k.gorev && k.gorev.asama) || '', sekmeAcik: k.sekmeId != null && !!ctx.views[k.sekmeId] })),
      botAyar: tur === 'sarf' ? T.botAyarSarf : T.botAyar, otoYeniden: T.otoYeniden, maxYeniden: T.maxYeniden, aramaBeklemeDk: T.aramaBeklemeDk, aramaDeneme: T.aramaDeneme, masaustu: app.getPath('desktop')
    };
  });
  // Mükerrer kontrolü: aynı kalem adı engellenir, aynı jenerik adı (farklı kalem adıyla) uyarıyla sorulur
  const katla = (v) => str(v).toLocaleLowerCase('tr-TR').replace(/ı/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u').replace(/\s+/g, ' ');
  ipcMain.handle('takip:ekle', (e, o, zorla, tur) => {
    o = o || {};
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    const ad = str(o.ad), jen = str(o.jenerik), tas = str(o.tasinir), bar = str(o.barkod);
    const anahtar = tur === 'sarf' ? tas : jen;   // aramada kullanılacak değer
    const ayniTur = T.kalemler.filter((k) => k.tur === tur);
    if (ad) {
      const ayni = ayniTur.find((k) => katla(k.ad) === katla(ad));
      if (ayni) return { ok: false, cesit: 'ad', id: ayni.id, ad: ayni.ad };
    }
    if (bar) {
      const ayni = ayniTur.find((k) => katla(k.barkod) === katla(bar));
      if (ayni) return { ok: false, cesit: 'barkod', id: ayni.id, ad: ayni.ad };
    }
    if (anahtar && !zorla) {
      const ayni = ayniTur.find((k) => katla(aranan(k)) === katla(anahtar));
      if (ayni) return { ok: false, cesit: 'anahtar', id: ayni.id, ad: ayni.ad };
    }
    const k = Object.assign(yeniKalemTaslak(), { id: ++T.sonId, tur, ad: ad || anahtar || bar, jenerik: jen, tasinir: tas, barkod: bar, miktar: str(o.miktar) });
    T.kalemler.push(k);
    kaydetHemen();
    return { ok: true, id: k.id };
  });
  // Sarf: birden çok barkodu tek seferde ekle. Her barkod ayrı kalem olur; adlar numaralanır ("Sütür 1", "Sütür 2"...).
  // Çok barkodda taşınır/jenerik adı boş bırakılır (aynı isim engeline takılmasın), arama barkodla yapılır.
  ipcMain.handle('takip:ekleToplu', (e, o, tur) => {
    o = o || {};
    tur = tur === 'sarf' ? 'sarf' : 'ilac';
    const liste = [...new Set((Array.isArray(o.barkodlar) ? o.barkodlar : []).map(str).filter(Boolean))];
    if (!liste.length) return { ok: false, hata: 'Barkod girilmedi' };
    const ayniTur = T.kalemler.filter((k) => k.tur === tur);
    const atlanan = [], yeni = [];
    liste.forEach((b) => {
      const v = ayniTur.find((k) => katla(k.barkod) === katla(b));
      if (v) atlanan.push({ barkod: b, ad: v.ad }); else yeni.push(b);
    });
    if (!yeni.length) return { ok: false, hata: 'Girilen barkodların hepsi zaten kayıtlı', atlanan };
    const taban = str(o.ad) || str(o.tasinir) || str(o.jenerik);
    const adlar = [];
    if (liste.length === 1) {
      adlar.push(taban || yeni[0]);
    } else {
      const baz = taban || 'Barkod';
      const mevcut = new Set(ayniTur.map((k) => katla(k.ad)));
      const re = new RegExp('^' + katla(baz).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ' (\\d+)$');
      let n = 0;
      ayniTur.forEach((k) => { const m = katla(k.ad).match(re); if (m) n = Math.max(n, Number(m[1])); });
      yeni.forEach(() => {
        n++;
        while (mevcut.has(katla(baz + ' ' + n))) n++;
        adlar.push(baz + ' ' + n);
        mevcut.add(katla(baz + ' ' + n));
      });
    }
    yeni.forEach((b, i) => T.kalemler.push(Object.assign(yeniKalemTaslak(), { id: ++T.sonId, tur, ad: adlar[i], barkod: b, miktar: str(o.miktar) })));
    kaydetHemen();
    return { ok: true, eklenen: yeni.length, adlar, atlanan };
  });
  ipcMain.handle('takip:guncelle', (e, id, alan, deger) => {
    const k = kalem(id);
    if (!k) return false;
    if (['ad', 'jenerik', 'tasinir', 'barkod', 'miktar', 'notlar'].includes(alan)) {
      k[alan] = str(deger);
      if (alan === 'ad' && k.sekmeId != null) {
        const t = ctx.tabBul(k.sekmeId);
        if (t && k.ad) { t.name = k.ad; ctx.cfgKaydet(); ctx.push(); }
      }
    } else if (alan === 'tarandi' || alan === 'talepYapildi') {
      k[alan] = !!deger;
    } else if (alan === 'ayar' && deger && typeof deger === 'object') {
      const sayisal = ['yuzde', 'min', 'max', 'adim', 'gun', 'maxTeklif', 'maxSayfa'];
      k.ayar = k.ayar || {};
      Object.keys(deger).forEach((a) => {
        const v = deger[a];
        if (sayisal.includes(a)) {
          const n = Number(v);
          if (v === '' || v == null || !(n > 0)) delete k.ayar[a]; else k.ayar[a] = Math.round(n);
        } else if (a === 'hastaneTek') {
          if (v === true || v === 'e') k.ayar.hastaneTek = true;
          else if (v === false || v === 'h') k.ayar.hastaneTek = false;
          else delete k.ayar.hastaneTek;
        }
      });
    } else return false;
    kaydet();
    return true;
  });
  // Silinen kalemin çalışan botunu da durdurur
  function botuDurdur(k) {
    if (k.gorev) k.gorev.asama = 'durduruldu';
    const v = k.sekmeId != null ? ctx.views[k.sekmeId] : null;
    if (v) { try { v.webContents.executeJavaScript("(function(){var b=document.getElementById('oDur');if(b)b.click();})()").catch(() => {}); } catch (err) {} }
  }
  // Kalemin botunun açtığı sekmeyi kapatır (kalem ve ilerleme listede kalır)
  function sekmeyiKapat(k) {
    if (k.sekmeId == null) return false;
    botuDurdur(k);
    try { ctx.sekmeKapat(k.sekmeId); } catch (err) {}
    k.sekmeId = null; k.gorev = null;
    return true;
  }
  ipcMain.handle('takip:sekmeKapat', (e, id) => {
    const k = kalem(id);
    if (!k) return false;
    if (!sekmeyiKapat(k)) return false;
    durum(k, k.sayfa > 1 ? `Sekme kapatıldı (${k.sayfa}/${k.toplamSayfa || '?'}. sayfada kalındı)` : 'Sekme kapatıldı');
    kaydetHemen();
    return true;
  });
  ipcMain.handle('takip:sil', (e, id) => {
    const k = kalem(id);
    if (!k) return false;
    botuDurdur(k);
    sekmeyiKapat(k);
    T.kalemler = T.kalemler.filter((x) => x.id !== id);
    kaydetHemen();
    return true;
  });
  // Toplu silme: seçili kalemler (ids) ya da tümü
  ipcMain.handle('takip:topluSil', (e, ids) => {
    const set = new Set((Array.isArray(ids) ? ids : []).map(Number));
    let n = 0;
    T.kalemler.forEach((k) => { if (set.has(k.id)) { botuDurdur(k); sekmeyiKapat(k); n++; } });
    T.kalemler = T.kalemler.filter((k) => !set.has(k.id));
    kaydetHemen();
    return n;
  });
  ipcMain.handle('takip:ara', (e, id, devam) => ara(id, !!devam));
  ipcMain.handle('takip:durdur', async (e, id) => {
    const k = kalem(id);
    if (!k) return false;
    if (k.gorev) k.gorev.asama = 'durduruldu';
    const v = k.sekmeId != null ? ctx.views[k.sekmeId] : null;
    if (v) { try { await v.webContents.executeJavaScript("(function(){var b=document.getElementById('oDur');if(b)b.click();})()"); } catch (err) {} }
    durum(k, 'Durduruldu');
    return true;
  });
  ipcMain.handle('takip:botayar', (e, o, tur) => {
    o = o || {};
    const hedef = tur === 'sarf' ? T.botAyarSarf : T.botAyar;
    ['yuzde', 'min', 'max', 'adim', 'gun', 'maxTeklif', 'maxSayfa', 'adimMs', 'gecisSn', 'deneme'].forEach((a) => {
      const n = Number(o[a]);
      if (n > 0) hedef[a] = Math.round(n);
    });
    if (typeof o.hastaneTek === 'boolean') hedef.hastaneTek = o.hastaneTek;
    kaydetHemen();
    return hedef;
  });
  ipcMain.handle('takip:genel', (e, o) => {
    o = o || {};
    if (typeof o.otoYeniden === 'boolean') T.otoYeniden = o.otoYeniden;
    if (Number(o.maxYeniden) >= 0) T.maxYeniden = Math.round(Number(o.maxYeniden));
    if (Number(o.aramaBeklemeDk) >= 1) T.aramaBeklemeDk = Math.round(Number(o.aramaBeklemeDk));
    if (o.aramaDeneme !== undefined && o.aramaDeneme !== '' && Number(o.aramaDeneme) >= 0) T.aramaDeneme = Math.round(Number(o.aramaDeneme));
    kaydetHemen();
    return true;
  });
  ipcMain.handle('takip:excel', (e, tur) => excelAl(tur, penDon(e)));
  ipcMain.handle('takip:excelyukle', (e, tur) => excelYukle(tur, penDon(e)));
  ipcMain.handle('takip:sablon', (e) => sablonIndir(penDon(e)));
  ipcMain.handle('takip:yedekal', (e) => yedekAl(penDon(e)));
  ipcMain.handle('takip:yedekyukle', (e) => yedekYukle(penDon(e)));

  return { sayfaYuklendi, komut, cokme, sekmeKapandi, pencereAc };
};
