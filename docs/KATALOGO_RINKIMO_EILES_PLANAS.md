# Katalogo rinkimo eilė

[Produkcinės patikros eiga ir sprendimų medis](KATALOGO_RINKIMO_SPRENDIMU_MEDIS.md).

Įgyvendinta katalogo eilė su ciklais, dalimis, lease apsauga ir idempotentišku paketų saugojimu. Produkcinis užbaigimas dar nepatvirtintas: 2026-10-18 gyvoje DB daug įjungtų dalių baigėsi `blocked` dėl srauto `expectedTotal` neatitikimo.

## Veikimas

- Cloudflare Worker paleidžia `sync-catalog.yml` kas 15 minučių. Vienas GitHub darbas turi 20 min. avarinį limitą, o rinkiklis dirba iki 10 min.
- Vienam target vienu metu laikomas vienas aktyvus ciklas. Patikrinta dabartinė kadencija leidžia automatinį ciklą kas 6 valandas po sėkmingo, dalinio ar nepavykusio ciklo; rankinis `requested_at` prašymas gali jį paleisti anksčiau.
- `catalog_target_parts` yra versijuotas skaidymo manifestas. Migracija saugiai sukuria po `root` dalį kiekvienam esamam target'ui. Vėlesnė migracija gali pridėti mažesnes kategorijų dalis, nekeisdama pirminio target'o ar jo produkto ryšių.
- Užduotys rezervuojamos atominiu `FOR UPDATE SKIP LOCKED` veiksmu. Lease galioja 3 min. ir darbuotojas jį pratęsia kas 30 s. Pasibaigęs lease grąžina užduotį į eilę; senas žetonas nebegali nieko įrašyti.
- Kiekvienas 200 produktų paketas gauna puslapio numerį ir stabilų produkto ID rinkinio hash. Pakartotas jau patvirtintas paketas grąžina `0` ir nekuria naujų kainos stebėjimų.
- `finish_sync_run(..., 'success', ...)` vykdomas tik užbaigus visas pirminio target'o manifesto dalis. Dalinės ar užblokuotos dalys nesikeičia dingusių prekių skaitiklių.
- 403/429 pristabdo visą šaltinį mažiausiai 60 min. Jei šaltinis grąžina `Retry-After`, naudojama ilgesnė reikšmė. Kitos laikinos klaidos kartojamos po 5, 15 ir 60 min.; nuo penkto bandymo dalis pažymima `blocked`.

Taikymo riba: dabartinė GitHub workflow ir eilės darbuotojo `SYNC_MAX_PRODUCTS`
reikšmė yra **15 000 produktų vienai užduočiai**. DB tikrintų įjungtų dalių
paskutiniuose įrašuose 2026-10-18 nė viena `expected_total` reikšmė šios ribos
neviršijo. Atskiras `sync_targets.expected_total` gali rodyti viso target'o,
įskaitant išjungtą `root` dalį, skaičių ir nėra vienos įjungtos dalies riba.

Produkciniame eilės režime DOM slinkimo fallback išjungtas. Sugedęs tiesioginis srautas užduotį atideda su diagnostika, todėl lėtas fallback nebeišnaudoja viso darbo limito. Diagnostinė komanda ir atskiras GitHub workflow gali naudoti fallback tyrimui.

## Manifesto plėtimas

Esamos `root` dalys sąmoningai nebuvo spėjamos suskaidyti į 25 konkrečius URL. Prieš pridėdami smulkesnes dalis, patvirtinkite URL diagnostiniu workflow ir įtraukite juos vienoje naujoje migracijoje:

```sql
insert into public.catalog_target_parts (target_id, part_key, url, priority)
values
  ('<target-id>', 'clothing-shirts', 'https://www.aboutyou.lt/c/...', 100),
  ('<target-id>', 'clothing-trousers', 'https://www.aboutyou.lt/c/...', 110);

update public.catalog_target_parts
set enabled = false, updated_at = now()
where target_id = '<target-id>' and part_key = 'root';
```

Išlaikykite pirminio URL prekės ženklo ir kitus filtrus. Eilės workflow ir darbuotojo dabartinė riba yra 15 000 produktų vienai užduočiai. Dalies skaidymą vis tiek rinkitės pagal realų kategorijų medį ir stebėtas srauto ribas, o ne vien pagal skaičių. Dalys gali persidengti: produktai deduplikuojami pagal šaltinį ir išorinį produkto ID.

## Diagnostika ir patikra

GitHub Actions workflow **Diagnose catalog stream** neturi DB paslapčių. Paleiskite jį bendrai kategorijai, prekės ženklo filtrui ir Premium kategorijai. Artefakte `events.jsonl` turi būti `category_stream_module_matched`, `initial_network_stream_decoded`, `stream_page_completed` ir žinomas `expectedTotal`.

Tiesioginio srauto aptikimas dabar įtraukia ir `service.grpc.lazy-…` asset modulius. Ankstesnis filtras juos atmesdavo, todėl GitHub rinkiklis pereidavo į lėtą slinkimą.

2026-09-22 „Premium“ apatinių drabužių kategorijos patikra: [GitHub diagnostika](https://github.com/mokinys98/AboutYou/actions/runs/35689457119) grąžino 867 unikalius produktus per 27 papildomus puslapius; srauto `pagination.total` buvo 890, o paskutinis puslapis nebeturėjo `nextState`. Atskiroje Playwright sesijoje svetainės natūralus slinkimas pagrindiniame produktų tinklelyje parodė tuos pačius 867 ID, nė vieno papildomo. Visame puslapyje buvo dar 56 ID atskirame produktų bloke ir viena reklaminė produkto nuoroda; jie nepriklauso pagrindiniam tinkleliui. Todėl 23 skirtumas nėra įrodymas, kad rinkiklis prarado tinklelio prekes. Dabartinis rinkiklis priima tiesioginį natūraliai pasibaigusį srautą nuo 99 % aprėpties. Tai leidžia pažymėti užduotį baigta, bet neleidžia jai išjungti nematytų produktų; dingusių produktų sutikrinimas tinkamas tik esant tiksliam kiekiui.

Vietinis SQL testas `supabase/tests/catalog_collection_queue_test.sql` tikrina lease perėmimą, seno lease atmetimą, idempotentišką puslapio įrašymą ir 60 000 sintetinių produktų ciklą. Jis skirtas tik tuščiai, izoliuotai testinei DB.

## VPS migracijų ir nuotolinės būsenos patikra

VPS DB migracijas savininkas taiko rankiniu būdu per Supabase SQL Editor pagal
projekto `AGENTS.md`. Šiame istoriniame plane buvusios PuTTY, SCP, SSH ir `psql`
komandos pašalintos; jų vykdyti nereikia.

- Prieš svarstant naują migraciją, pirmiausia naudoti tik skaitomą patikrą ir
  patvirtinti gyvų funkcijų apibrėžimus.
- Esamą eilės migraciją kartoti negalima vien dėl to, kad trūksta įrašo
  migracijų žurnale. VPS schemos migracijų žurnalas šios patikros metu nerastas;
  gyvos funkcijos atskirai patikrintos pagal turinio žymeklius.
- Naujiems nuotoliniams DB pakeitimams SQL turi būti paruoštas atskirame
  `supabase/migrations/` faile, su atskira read-only patikra ir aiškiu
  perdavimu savininkui. Codex jo VPS netaiko.

## Patikrinta būsena 2026-10-18

Gyva DB patikrinta per leidžiamą `codex_reader` tunelį. Kiekviena sesija pradėta `BEGIN READ ONLY` ir baigta `ROLLBACK`. Nurodytas laikas UTC.

- Produkcijos commit patvirtintas ankstesne naršyklės patikra: `main` HEAD ir paskutinis sėkmingas `sync-catalog.yml` #2908 naudojo `a33676979dc007e6b7ac188b54df4bd2cbc83cea`.
- 10:05 UTC bazinėje eilės patikroje per paskutines 24 val. sukurta 209 užduotys: 70 `completed`, 15 `retryable`, 124 `blocked`; tuo metu 0 `processing`. Visose eilėse iš viso buvo 2 980 `blocked`, 30 `retryable`.
- Per paskutines 24 val. buvo 201 katalogo ciklas: 66 `success`, 120 `partial`, 15 `running`. Tai nėra 24 val. stebėjimas po išleidimo, nes šios diagnostikos metu pataisa nebuvo išleista.
- Naujos eilės užduotyse per paskutines 24 val. aptikta 1 `403` klaida ir 0 `429`. `sync_target_products` momentinėje būsenoje 43 101 eilutė turėjo `missing_successful_runs > 0`; iš jų 7 157 buvo aktyvios, 35 944 neaktyvios. Didžiausias skaitiklis – 257. Tai bendras esamas skaitiklis, ne vien diagnostinių bandymų sukelti pokyčiai.
- Diagnostikos workflow #9 ([Atviri batai](https://github.com/mokinys98/AboutYou/actions/runs/39117084267)) rinko 977 produktus per 31 puslapį, srautas deklaravo `expectedTotal=1003`, baigėsi be `nextState`, `rateLimited=false`; neatitikimas 26. Tuo pačiu metu matytas ABOUT YOU puslapis deklaravo 981 prekę, pagrindinio tinklelio DOM turėjo 977 unikalius produktų ID, atskiras rekomendacijų tinklelis – 64. Pagrindinio tinklelio ID skaičius sutampa su srauto skaičiumi, bet konkrečių abiejų ID aibių lygybė dar nepatvirtinta.
- Diagnostikos workflow #10 ([Premium džemperiai](https://github.com/mokinys98/AboutYou/actions/runs/39117097337)) rinko 796 produktus per 25 puslapius, srautas deklaravo `expectedTotal=822`, baigėsi be `nextState`, `rateLimited=false`; neatitikimas 26. Atsakymai išplėstinėje logų dalyje buvo HTTP 200. Tuo pačiu metu ABOUT YOU puslapis deklaravo 800 prekių, o pagrindinio tinklelio DOM buvo įkelti 796 produktų ID. Skaičių sutapimas nepatvirtina ID aibių lygybės.
- Atsisiųsti senieji workflow artefaktai dabar yra [#9 `products.json`](artifacts/catalog-stream-diagnostics-9/2026-10-18T09-53-40-855Z/products.json) ir [#10 `products.json`](artifacts/catalog-stream-diagnostics-10/2026-10-18T09-54-03-702Z/products.json). Juose atitinkamai 977/977 ir 796/796 unikalūs srauto ID; senieji artefaktai pagrindinio tinklelio ID neturi.
- 11:59–12:00 UTC abu URL pakartotinai patikrinti viename Playwright puslapyje: pirmiausia rinktas direct srautas, tada natūraliai slinktas puslapio pagrindinis tinklelis, išsaugant grupių ID ir DOM kontekstą. `Atviri batai`: srautas 971, pagrindinis tinklelis 971, atskira grupė 64, `expectedTotal=998`, skirtumas 27. `Premium džemperiai`: srautas 794, pagrindinis tinklelis 794, rekomendacijų grupė 96, `expectedTotal=821`, skirtumas 27. Pagrindinės grupės DOM `enhancedGridMeasure` turėjo 971/794 ID ir prieš ją buvo atitinkama kategorijos `h1`; džemperių 96 ID grupė yra po antrašte „Atrask tendencijas…“. Abiem atvejais srauto ir pagrindinio tinklelio ID aibės lygios: 0 trūkstamų ir 0 perteklinių ID.
- Pakartotinio bandymo visi stebėti `GetProductStream*` HTTP atsakymai buvo 200; 403/429 nebuvo. Abejuose srautuose gautos prekės natūraliai išseko žemiau deklaruoto kiekio, todėl `complete=false`. Tikslūs srauto ir tinklelio ID sąrašai, grupių antraštės ir DOM protėviai: [Atviri batai palyginimas](artifacts/catalog-grid-id-comparison-20261018/atviri-batai.json) ir [Premium džemperių palyginimas](artifacts/catalog-grid-id-comparison-20261018/premium-dzemperiai.json).
- Tiesioginis srautas abiem naujai patikrintais URL grąžino visas matomas pagrindinio tinklelio prekes. Šiuose dviejuose pavyzdžiuose nėra pagrindo rinkiklio selektoriaus pataisai. 27 prekių skirtumas yra tarp šaltinio `expectedTotal` ir pagrindinio tinklelio ID aibės; išlaikyti esamą apsaugą, kuri neleidžia šiam nepilnam skaičiui perrašyti dingusių prekių skaitiklių.

## Dabartiniai užbaigimo TODO

1. [x] Patvirtinti produkcijos revision: `main` ir paskutinis sėkmingas katalogo sync #2908 naudojo `a33676979dc007e6b7ac188b54df4bd2cbc83cea`.
2. [x] Paleisti dvi tiesioginio srauto diagnostikas, vieną `Atviri batai`, kitą `Premium džemperiai` kategorijai; abi grąžino `rateLimited=false` ir natūralų srauto pabaigos būvį.
3. [x] Palyginti srauto ir pagrindinio tinklelio ID aibes abiem neatitinkančioms kategorijoms; rezultatai ir visi ID išsaugoti `docs/artifacts/catalog-grid-id-comparison-20261018/`.
4. [x] Nuspręsti dėl siauros pataisos: šiose dviejose kategorijose srauto ID sutampa su pagrindiniu tinkleliu, todėl selektoriaus pataisa nepagrįsta. 99 % priėmimo taisyklė ir dingusių prekių skaitiklių apsauga nepakeista.
5. [x] Pataisos leidimas nereikalingas, nes ID palyginimas neparodė rinkiklio praleistų pagrindinio tinklelio prekių. Produkcinis kodas nekeistas ir naujas release nepaleistas.
6. [x] Įvertinti po leidimo stebėsenos sąlygą: šiame tyrime 24 val. stebėjimas netaikomas, nes pataisa nepagrįsta ir nebuvo išleista. Jei ateityje bus patvirtintas atskiras produkcinis pakeitimas, jo 24 val. stebėjimo langą pradėti po to pakeitimo leidimo.

**Sprendimas:** abiejų pakartotinai patikrintų kategorijų srauto ir pagrindinio tinklelio ID aibės sutapo tiksliai. Rinkiklio pataisa ir leidimas nepagrįsti; 24 val. stebėjimo po leidimo nereikia pradėti, kol nėra atskiro patvirtinto produkcinio pakeitimo.

## Istorinė perdavimo suvestinė (2026-09-23)

Žemiau palikti to meto įgyvendinimo įrašai. Šiandienos būsena ir likę darbai yra
skyriuje „Patikrinta būsena 2026-10-18“ ir „Dabartiniai užbaigimo TODO“.

### Kas atlikta

- Įdiegta katalogo užduočių eilė su ciklais, dalimis, užduočių būsenomis, 3 minučių lease, lease pratęsimu, `FOR UPDATE SKIP LOCKED`, bandymų atidėjimu ir idempotentišku puslapio įrašymu.
- Įdiegtas vienas darbuotojas, kuris per vieną paleidimą dirba iki 10 minučių; GitHub workflow turi 20 minučių avarinį limitą.
- Produkciniame režime DOM slinkimo fallback išjungtas. Tiesioginio srauto klaida užduotį palieka eilėje su diagnostika.
- ABOUT YOU modulio aptikimas pataisytas: `service.grpc.lazy-*` tarpiniai moduliai išskleidžiami iki tikro `service.grpc-*` modulio.
- Diagnostikos workflow saugo `events.jsonl`, `summary.json`, produktus ir pradinės būsenos struktūras; workflow neturi DB paslapčių.
- `sync-catalog.yml` ir staging workflow dabar naudoja `pipefail`, todėl GitHub nebepaslepia `npm` klaidos už žalio veiksmo rezultato.
- Eilės RPC teisės apribotos `service_role`; vieši klientai lentelių skaityti ir keisti negali.

### Migracijos

1. `20260921122000_add_catalog_collection_queue.sql` – sukuria eiles lenteles, RPC ir pradines `root` dalis.
2. `20260921130000_limit_catalog_cycle_cadence.sql` – neleidžia tam pačiam target'ui kurti naujo ciklo dažniau nei kas 24 valandas.
3. `20260922090000_fix_catalog_queue_claim_ambiguity.sql` – pašalina PostgreSQL `42702 target_id is ambiguous` klaidą funkcijoje `claim_catalog_collection_task`.

Istoriniame 2026-09-23 įraše savininkas patvirtino trečios migracijos patikrą: `fixed = true`. Dabartinė gyvų funkcijų patikra pateikta aukščiau; migracijų istorijos lentelė neaptikta.

### Diagnostikos rezultatai

- Calvin Klein filtro paleidimas patvirtino tiesioginį srautą, puslapiavimą ir `expectedTotal: 1785`.
- Bendra „Batai“ kategorija patvirtino tiesioginį srautą ir `expectedTotal: 7398`.
- Premium kategorijos paleidimas rado `expectedTotal: 890`, bet gavo 867 pagrindinio tinklelio produktus. Natūralus svetainės slinkimas parodė tuos pačius 867 ID; kiti puslapio ID priklauso atskiram rekomendacijų blokui ir reklamai. Tai nėra įrodytas rinkiklio praradimas, todėl ši grupė tebėra `complete: false`.

### Produkcinio sync būklė (istorinis 2026-09-23–24 įrašas)

Po `42702` pataisos darbuotojas pradėjo realiai imti užduotis ir įrašyti produktus. Naujausiame darbe buvo paimta 12 užduočių ir įrašyta 11 162 produktų paketų, taip pat paprašytas skaitymo modelio atnaujinimas.

Dabartinė eilė neužbaigia grupių, kai `collected_count < expected_total`, todėl užduotys lieka `retryable`. Iki 2026-09-24 didelės grupės pasiekdavo `SYNC_MAX_PRODUCTS=5000` ribą, o dalis mažesnių URL baigdavosi keliais produktais žemiau šaltinio deklaruojamo `expectedTotal`. Tai apsaugo nuo klaidingo ciklo užbaigimo, tačiau reiškia, kad grupės kartojamos ir po penkto bandymo gali tapti `blocked`.

### 2026-09-24 mastelio pakeitimai

- Workflow ir queue worker limitas paruoštas kelti iki `SYNC_MAX_PRODUCTS=15000`.
- Pirminis PostgreSQL įrašymo batch mažinamas nuo 200 iki 100 produktų; `57014` atveju lieka adaptyvus skaidymas iki 50 ir 25.
- `sync_targets.expected_total` saugos paskutinį root grupės šaltinio `expectedTotal`; migracija taip pat užpildys esamas grupes iš naujausios root užduoties.
- Admin UI aiškiai rodo, kad realus claim eiliškumas yra ciklo amžius, tada mažesnis grupės prioritetas, tada mažesnis dalies prioritetas.
- Šie pakeitimai pradės veikti tik įkėlus kodą ir pritaikius `20260924073825_persist_catalog_target_expected_total.sql` VPS.

### Git istorija

- `6af37a0` – eilės įgyvendinimas.
- `5efe7ae` – ciklo kadencijos migracijos paruošimas.
- `2291b8e` – tiesioginio `service.grpc.lazy-*` modulio aptikimo pataisa.
- `030fa12`, `98ef8f3` – nepilno srauto diagnostika ir teisingas `direct-stream` režimo raportavimas.
- `4416713` – PostgreSQL claim pataisa ir workflow `pipefail`.
- `0e4edac` – Premium tinklelio ir srauto palyginimo išvada.

Tuo metu šie katalogo eilės pataisymai buvo šakoje `fix/premium-stream-diagnostics`. 2026-10-18 darbo šaka yra `main`, tačiau tai nepatvirtina produkcinio workflow revision; dabartinė patikros spraga aprašyta aukščiau.

### To meto likę darbai

2026-09-23–24 sąrašą pakeitė aukščiau esantis 2026-10-18 užbaigimo TODO. Ankstesni punktai palikti kaip istorinis kontekstas, ne kaip dabartiniai nurodymai.

## Metaduomenų rinkimo pataisa — 2026-09-23

Ši metaduomenų pataisa buvo fiksuota vietinėje `fix/premium-stream-diagnostics` šakoje; ši eilutė yra 2026-09-23 būsenos įrašas, ne dabartinės šakos ar diegimo patvirtinimas.

### Nustatyta priežastis

- [Metaduomenų workflow 35803575773](https://github.com/mokinys98/AboutYou/actions/runs/35803575773) apdorojo 3 009 prekes: `payload_ok=0`, `complete=0`, `retryable=3009`, tačiau GitHub rezultatas buvo `success`.
- [Workflow 35819764168](https://github.com/mokinys98/AboutYou/actions/runs/35819764168) jau nepaėmė užduočių (`claimed=0`); suvestinėje buvo 37 549 aktyvios prekės, 1 `complete`, 37 156 `retryable`, 392 `sourceUnavailable`. Vien šis žurnalas neatskleidžia, ar eilė laukia būsimo termino, ar turi `infinity` įrašų.
- Dabartinės aktyvios prekės HTML neturi `ArticleDetailService/GetProductBulk` payload. Svetainė jį gauna asinchronine gRPC užklausa. Senasis darbuotojas naudojo tik HTTP HTML gavimą, todėl negalėjo paimti šių duomenų. Priežastis atkartota viešame šaltinyje be VPS prieigos.
- Administravimo 0 % skaičiuojamas iš aktyvių prekių dabartinės sinchronizacijos `complete` būsenos. „32 927 prekių su metadata“ yra atskiras turimų metaduomenų rodiklis. „53 % kataloge“ taip pat nėra metaduomenų aprėptis. Katalogo srauto neužbaigtumas ir metaduomenų gavimo klaida yra atskiros problemos.

### Pakeitimai

- Darbuotojas atidaro prekės puslapį ir perskaito svetainės natūralų `GetProductBulk` atsakymą. Jį dekoduoja tuo metu puslapio įkeltas `ArticleDetailService` modulis; asset hash nekoduojamas pastoviai. HTML payload kelias išlieka palaikomas.
- Išlaikoma produkto ID ir galutinio URL patikra, schemos kontrolė, visų keturių detalių sekcijų būsenos, 403/429 stabdymas. Atsižvelgiama ir į JavaScript peradresavimą, kai pašalintos prekės pradinis HTTP atsakymas dar yra 200.
- Visas vienos prekės gavimas, įskaitant atsakymo turinį ir dekodavimą, ribojamas 25 sekundėmis; puslapis visada uždaromas. Į raw archyvą neperduodami `basketToken`, `trackingSection`, `trailers`.
- Laikinos / schemos klaidos ir ribojimas nustato exit 1. Tuščia eilė savaime nėra klaida. Kai paimta bent 25 prekių, nėra nė vienos sėkmės ir bent 20 laikinų / schemos klaidų, darbas stabdomas, nelaukiant tūkstančių nesėkmių.
- Klaidų kodai ir skaitikliai matomi žurnale; produkcinis ir staging workflow išsaugo logą 14 dienų ir naudoja `pipefail`.
- Pridėtas `Diagnose product metadata` workflow ir vietinė `diagnose:metadata` komanda be DB paslapčių ar `.env` skaitymo.
- Parserio versija lieka 5: taisomas transportas, o ne žinomų laukų interpretacija. Naujos SQL migracijos šiai pataisai nereikia.

### Patikra ir paleidimas

Vietiniai testai: 138/138; providerio ir sync TypeScript patikra sėkminga. Gyvi šaltinio testai: 3/3 (`32237548`, `32190350`, `15135978`), visais atvejais gauti tinkami payload, ID, nuotraukos, dydžiai ir keturios detalių sekcijų būsenos. Seni gyvų testų URL atnaujinti, nes pirmasis senas produktas jau nukreipia į prekės ženklo puslapį. Katalogo testų harness papildytas po ankstesnio pakeitimo trūkusia tikra `collectStreamItems` funkcija.

Viešo šaltinio diagnostika iš projekto šaknies:

```powershell
npm.cmd run diagnose:metadata -- "https://www.aboutyou.lt/p/vans/sportbaciai-be-auliuko-32237548"
```

Santrauka: `apps/sync/test-results/metadata-diagnostics/summary.json`. Kiekvienam URL tame pačiame kataloge taip pat paliekamas Playwright trace `traces/<nr>.zip`, išvalyta network įvykių laiko juosta santraukoje ir, timeout atveju, `timeout-<nr>.png`. Prekei dingus iš šaltinio, naudokite dabartinį aktyvios prekės URL.

Po kodo sujungimo į workflow naudojamą `main` šaką pirmiausia patikrinkite viešą šaltinį su `Diagnose product metadata`. Savininkas tada gali paleisti `Sync product metadata` su `max_products=50`; tikrinkite `payload_ok`, `complete`, `failure_codes` ir workflow baigtį. Šis produkcinis paleidimas naudoja VPS, todėl Codex jo nevykdė.

Šis metaduomenų skirsnis yra istorinis, ne katalogo eilės dabartinis runbook. Jo senos `psql` / VPS vykdymo instrukcijos pašalintos; dabartinė nuotolinės DB patikros ir pakeitimų tvarka aprašyta skirsnyje „VPS migracijų ir nuotolinės būsenos patikra“ aukščiau.
