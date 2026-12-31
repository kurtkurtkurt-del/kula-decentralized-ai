# bağlantı mimarisi

24.11.2026'da konuşulup karar verilenler. Bu sayfa
önümüzdeki haftaların planıdır: neye karar verdik, hangi kurallara uyacağız, hangi adımları hangi
sırayla atacağız. Bugün kurulu olan yollar [INTERNET.md](INTERNET.md) ve [ANCHOR.md](ANCHOR.md)'de.

31.12.2026: adım 1 (model taşınmaz) ve adım 2 (bir cihaz, bir satır) ile D1–D4 bilgisayarlarda kodda
ve testlerde var; gerçek iki cihazda henüz denenmedi. Telefon uygulamasında `/prepare` yok: ona
giden parça eskisi gibi ağdan geçer. Adım 3
(tek akış) sayfada: nerede, hangi ağ, cihazlar, model, plan; deneme cihazlarıyla gezildi, gerçek
cihazla henüz değil.

## amaç

Kendi cihazlarımızı ve çevremizdekileri (bir bilgisayar, uzaktaki bir arkadaşınki, telefonlar),
nerede olurlarsa olsunlar birleştirip tek bir cihaza sığmayan bir modeli çalıştırmak. Yavaş olabilir.
Bizim işlettiğimiz ya da kiraladığımız bir sunucu olmadan.

## bugünün kararları

1. **Hedef kendi çevremiz.** Yabancılara açık bir dünya ağı kurmuyoruz.
2. **Sunucu yok.** Bizim işlettiğimiz ya da kiraladığımız bir makine mimarinin parçası değil.
3. **Doğrudan bağlantı kurulabiliyorsa bugünkü gibi kurulur.** Kurulamıyorsa yollar sırayla denenir.
4. **Son yol gizli kapıdır: ertelendi.** Fikir: her cihaz, kapalı bir ağda bile, kimsenin sahibi
   olmadığı Tor ağı üzerinden kendi kalıcı adresini alır (Bitcoin kapalı bilgisayarlar için
   aynısını yapıyor). Aynı akşam karar: **Tor kısmı şimdilik yapılmıyor**, geri kalanı yapılıyor.
   Sonucu: uzak bağlantı, çevrede kapısı açık bir cihaz varken çalışır (2. ve 3. yol). İki taraf
   da kapalı ağdaysa (paylaşılan bir ağ ile gerçek adres vermeyen bir ev) bağlantı yoktur.
5. **Model taşınmaz.** Her cihaz modeli kaynağından kendisi indirir. İnternet üzerinden yalnızca
   kelime başına küçük veri geçer.
6. **Kimlik anahtardır ve güven bir kez verilir.** Her cihazın kendi ürettiği bir anahtarı vardır.
   Bir kez güvenilen cihaz, hangi ağdan çıkarsa çıksın aynı cihazdır ve yeniden eşleşme istemez.
7. **Sistem hangi yolu seçtiğini söyler.** Her bağlantıda ekranda hangi yolun kullanıldığı yazar.
8. **Yavaşlık kabul.** Ölçü hız değil, modelin çalışması.
9. **Sohbet başlatmak tek akıştır.** Cihaz bağlamak, cihaz seçmek ve model seçmek ayrı yerler
   olmaz; "start a chat" hepsini sırayla sorar ([aşağıda](#sohbet-başlatma-akışı)).
10. **Sistem gerekeni kendi seçer.** Model seçilince hangi cihazların, hangi modun ve hangi yolun
    kullanılacağını sistem, bir kez güvenilmiş cihazların arasından kendisi seçer ve kullanır.
    Cihaz eklemek bir kerelik iştir, her sohbette yapılmaz.
11. **Emin olmak uygulamanın işidir.** Doğru dosya indi mi, cihazlar aynı modele mi sahip, model
    doğru çalışıyor mu: bunları uygulama kendisi kontrol eder ve düz bir cümleyle söyler. Onay
    vermek ve seçmek de uygulamanın içindedir. Uygulamayı indirmiş bir insan terminal ya da
    yardımcı olmadan hepsini yapabilir.

## neden değişiyor

Bugünkü tasarımın tek yanlış varsayımı: *çevrede en az bir evin kapısı internetten açılabilir.*
Bu, modemin ve internet sağlayıcısının şansına bağlı. ANCHOR.md bunu kendi sınırı olarak yazıyor
("no anchor without a reachable home").

Paylaşılan, kapalı bir ağda (yurt, otel, işyeri) sık görülen durum: IPv6 yok, dışarı çıkış açık,
modemden kapı açma isteğine cevap yok ve dışarıya gösterilen kapı numarası her hedef için farklı
(katı tip). Son maddenin anlamı: "aynı anda dışarı çıkıp ortada buluşma" (hole punching) böyle bir
ağda işe yaramaz. O yöntem plana geri alınmıyor.

## üç katman

```
 ┌──────────────────────────────────────────────────────────────┐
 │ HESAP    model cihazlara bölünür; model taşınmaz,            │
 │          aradan yalnız kelime başına küçük veri geçer        │
 ├──────────────────────────────────────────────────────────────┤
 │ YOL      sırayla denenir, ilk cevap veren kazanır:           │
 │                                                              │
 │          1 aynı wi-fi      ──► doğrudan          (bugün var) │
 │          2 açık kapı       ──► doğrudan          (bugün var) │
 │          3 çapa            ──► çevreden biri taşır (bugün var)│
 │          4 gizli kapı      ──► Tor ağı taşır         (YENİ)  │
 │                                                              │
 │          hangi yol seçildiyse ekranda yazar                  │
 ├──────────────────────────────────────────────────────────────┤
 │ KİMLİK   her cihazın kendi anahtarı; bir cihaz = bir kayıt;  │
 │          güven bir kez verilir, ağ değişince sorulmaz        │
 └──────────────────────────────────────────────────────────────┘
```

Her yolun içinden aynı kapı protokolü geçer ([GATE.md](GATE.md)): uçtan uca şifreli, iki tarafın
sertifikası sabit. Taşıyan (çapa ya da Tor) içeriği göremez.

## kurallar

### kimlik

- **K1.** Anahtar cihazda üretilir ve cihazdan çıkmaz. Cihazın kimliği odur; ad ve adres değildir.
- **K2.** Bir cihaz cihaz defterinde **tek satırdır**. Kablo, wi-fi, internet, çapa, gizli kapı o
  satırın yollarıdır. (Bugün aynı telefon kablo ve wi-fi için iki ayrı satır tutuyor.)
- **K3.** Güveni insan verir, bir kez. Ağ, adres ya da yol değişince yeniden sorulmaz. Güven yalnız
  insan kaldırınca biter.
- **K4.** Adres yalnız ipucudur. Bir adreste cevap veren, sabitlenmiş sertifikayı gösterirse o
  cihazdır; göstermezse hiçbir şeydir.
- **K5.** "Benim cihazım" ile "arkadaşımın cihazı" ayrımı kalır ve cihazın satırına aittir, yola
  değil.

### yol

- **Y1.** Sıra sabittir: aynı wi-fi → açık kapı → çapa (→ gizli kapı, ertelendi). Hızlı yol cevap veriyorsa
  yavaş olan kullanılmaz; hızlı yol geri gelince ona dönülür.
- **Y2.** Hiçbir cihazdan kapı açması beklenmez. Dışarı çıkabilen her cihaz ulaşılabilir olmalıdır.
- **Y3.** Bizim makinemiz gerekmez. Barındırılan aktarıcı ([RELAY.md](RELAY.md)) isteyen için
  kalır, varsayılan olmaz.
- **Y4.** Ekran her cihaz için hangi yolun kullanıldığını ve bunun hıza etkisini bir cümleyle söyler.
- **Y5.** Gizli kapı adresi cihazın anahtarından türer ve adres defterine bir yol olarak yazılır;
  yeni bir kimlik ya da yeni bir eşleşme getirmez.
- **Y6.** İnternete bakan her yeni şey, yayınlanmadan önce güvenlik okumasından geçer
  ([SECURITY.md](SECURITY.md)).

### hesap

- **H1.** Model dosyası cihazlar arasında internet üzerinden gönderilmez. Her cihaz kaynağından
  indirir ve sha256 ile doğrular. Aynı wi-fi'de cihazdan cihaza kopya hızlandırma olarak kalabilir.
- **H2.** Yüklerken aradan geçen yalnız "sende bu parça var mı" sorusu ve cevabıdır.
- **H3.** Çalışırken aradan geçen yalnız kelime başına küçük ara veridir.
- **H4.** Bir cihaz düşerse ya da ağ değiştirirse payını kendi diskinden yeniden yükler; sohbet
  kaybolmaz.
- **H5.** Planlayıcı başlamadan önce yolu ve beklenen hızı söyler; insan böl ya da ayrı der.

## sohbet başlatma akışı

Bugün sihirbaz önce telefonun nasıl bağlı olduğunu (kablo ya da aynı wi-fi), sonra modeli, sonra
modu, en son cihazları soruyor (`node/src/ui/static/wizard.js`). Yeni akış önce **nerede**, sonra
**kimlerle**, en son **hangi model** diye sorar:

```
 start a chat
   ├─ this device ───────────────────────────────► model ─► yükle
   └─ a network
        ├─ local network ─┐
        └─ far away ──────┴─► cihazlar ─► model ─► sistem seçer ─► yükle
                              (bildiklerin     (bu cihazlarla   (gereken cihazlar,
                               hazır gelir)     hangisi çalışır)  mod, yol)
```

- **A1.** İlk soru tek: bu cihaz mı, bir ağ mı. "Bu cihaz" doğrudan modele gider.
- **A2.** Ağ iki türdür: **local network** (aynı wi-fi, kablo) ve **far away** (açık kapı, çapa,
  gizli kapı). İnsan yolu seçmez; yolu sistem seçer (Y1) ve hangisini seçtiğini söyler (Y4).
- **A3.** Bir kez güvenilmiş cihazlar listeye kendiliğinden gelir, o an ulaşılabilenler seçili
  olarak (K3). İnsan isterse tek tek çıkarır ya da ekler. Yeni bir cihaz eklemek bir kerelik iştir
  ve aynı ekrandan yapılır: yakında QR, kod ya da kablo; uzakta davet.
- **A4.** Model en son sorulur ve liste seçilen cihazlara göre çizilir: hangisi çalışır, hangisi
  sığmaz, beklenen hız ne. Sığmayan model gizlenmez, nedeni yazılır.
- **A5.** Ayrı bir "cihaz bağla" sayfası kalmaz; her şey bu akıştan geçer.
- **A6.** Model seçilince sistem gerekeni kendi seçer: listedeki cihazlardan hangilerinin
  kullanılacağını, modu (tek başına / ayrı / bölünmüş) ve her cihazın yolunu. Gerekmeyen cihaz
  kullanılmaz. Ekran seçimi bir cümleyle söyler; insan isterse değiştirir. Mod artık ayrı bir soru
  değildir.

## uygulamanın içindeki kontroller

Bugün var olanlar: indirmede sha256 (tutmazsa dosya saklanmaz), aynı llama.cpp sürümü, beynin
kabul et / reddet kartları, güven sayfası. Yeni kurallar bunların üstüne gelir.

- **D1. Yüklemeden önce** uygulama dört şeye bakar: her cihazdaki dosyanın parmak izi, cihazların
  aynı dosyaya sahip olması, motor sürümü, yol. Biri tutmuyorsa yükleme başlamaz ve neden yazılır.
- **D2. Yüklerken** ekranda karşıya giden veri yazar. H1 çalışıyorsa bu birkaç MB'tır; modelin
  boyutuna yaklaşıyorsa uygulama bunu söyler.
- **D3. Yüklemeden sonra** uygulama kısa bir deneme sorusu sorar ve cevabın beklenenle aynı
  olduğuna bakar. Sonuç tek satırdır: çalışıyor ya da çalışmıyor, nedeniyle.
- **D4. İnsanın kararı gereken her şey uygulamada sorulur**, onayla / reddet ile: bir cihaza
  güvenmek, bir cihaza model indirtmek, yavaş bir yolu kullanmak, mobil veri harcamak.
- **D5. Hiçbir adım terminal istemez.** Bu sayfadaki her "bitti sayılır" ölçütü uygulamanın
  ekranında görülebilir olmalıdır.

## adımlar

Tek kişiyiz. Her adım tek başına işe yarar, bir haftayı geçmez ve senin kendi cihazlarınla
deneyebileceğin bir testle biter. Bir adım bitmeden sonraki başlamaz.

| # | adım | bitti sayılır | neyle denenir |
|---|---|---|---|
| 0 | **Önce ölç.** Üç bilinmeyeni doğrula (aşağıda) | üçünün de cevabı bu sayfada yazıyor | bilgisayar, paylaşılan ağ, uzaktaki bilgisayar |
| 1 | **Model taşınmaz.** Bölünmüş modda her cihaz kendi indirdiği dosyadan yükler | bölünmüş yüklemede karşıya giden veri birkaç MB'ı geçmiyor ve bu sayı ile deneme sorusunun sonucu ekranda yazıyor | Mac + telefon |
| 2 | **Bir cihaz, bir satır.** Cihaz defteri anahtara göre tutulur, yollar satırın altına girer | telefon kablodan wi-fi'ye, wi-fi'den mobil veriye geçince aynı satırda kalıyor, yeniden eşleşme yok | Mac + telefon |
| 3 | **Tek akış.** "start a chat": bu cihaz ya da ağ → yakın ya da uzak → cihazlar → model | bir sohbet, başka hiçbir sayfa açılmadan ve bilinen cihazlar yeniden eklenmeden başlıyor; cihazları, modu ve yolu sistem seçiyor | Mac + telefon |
| 4 | ~~**Gizli kapı, bilgisayarlar.**~~ **Ertelendi** (karar 4) | | |
| 5 | **Uzakta bölünmüş mod.** Açık kapı ya da çapa üzerinden bölünmüş mod, kopunca kendi diskinden devam | bağlantı kesilip gelince sohbet sürüyor | bilgisayar + uzaktaki bilgisayar |
| 6 | **Telefon.** Aynı yol telefonda | telefon mobil veride, kimsenin kapısı açık değilken kümeye giriyor | telefon + Mac |
| 7 | **İki ev, tek model.** | hiçbir cihazın tek başına çalıştıramadığı bir model iki evle cevap veriyor | hepsi |

## henüz doğrulanmayanlar (adım 0)

1. **llama.cpp b11157, karşı cihazın kendi dosyasından yüklemesine izin veriyor mu?** Kaynak
   kodda okundu (24.11, `ggml/src/ggml-rpc/ggml-rpc.cpp`), henüz çalıştırılmadı: soran taraf 10
   MB'tan büyük her ağırlık parçasının parmak izini (FNV-1a, 64 bit) hesaplar ve önce yalnız onu
   yollar; karşı taraf saklama klasöründe o adla (16 hex) bir dosya bulursa parçayı diskten
   yükler, bulamazsa parça ağdan gelir ve saklanır. 10 MB'tan küçük parçalar her zaman ağdan
   gider. Yani cihaz kendi indirdiği dosyanın parçalarını o klasöre önceden koyarsa büyük parçalar
   taşınmaz. Bedeli: saklama klasörü büyük parçaların ikinci bir kopyasını tutar.
2. **Tor kapalı bir ağdan çalışıyor mu, ne kadar hızlı?** Ertelendi (karar 4).
3. **Uzaktaki ev açık kapı verebiliyor mu?** Veriyorsa 2. ve 3. yol bugün çalışır ve gizli kapı
   yalnız yedek olur. Vermiyorsa gizli kapı tek yoldur.

Ayrıca bilinmesi gerekenler: Tor'u masaüstü uygulamasına ve apk'ya koymanın boyutu ve pil bedeli;
Tor ağına yük bindirmemek (H1 bunun için şart).

## vazgeçilenler

- **Aynı anda dışarı çıkma (hole punching).** Kapalı ağda çalışmaz (yukarıda).
- **Kiralık çapa.** Bir akşamda çalışır, ama bir sunucuya bağlar ve yanlış varsayımı yerinde bırakır.
- **Herkese açık rehber (DHT).** Hedef kendi çevremiz; gerekmiyor.
