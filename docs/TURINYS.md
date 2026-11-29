# Dokumentacijos turinys

Šis failas yra pagrindinis projekto dokumentacijos įėjimo taškas. Projekto šaknyje
sąmoningai palikti tik `README.md` ir `AGENTS.md`; teminė dokumentacija laikoma
šiame `docs/` kataloge.

**Bendras vaizdas (2026-10-18):** katalogo DB refresh incidentas išspręstas,
tačiau filtrų tikslumo ir sąsajos priėmimas dar atviras. Rinkimo eilės diagnostika
parodė dvi `expectedTotal` neatitiktis; pagrindinio tinklelio ID kiekiai sutapo su
srauto rezultatais, tačiau pačių ID aibių lygybė nepatvirtinta, todėl pataisa
neišleista. Rinkimo, AI ir stebėsenos darbams dar trūksta produkcinio priėmimo
įrodymų.
Supabase → VPS migracijos plane nurodyta **100/100**, nors dokumente dar yra
atskirų neužbaigtų uždarymo punktų. Čia suregistruoti **14 teminių Markdown
dokumentų** ir **1 pagalbinė SQL patikra**.

Skaičiai `0–100` yra dokumentuose nurodyti arba aiškiai pažymėti ankstesni
progreso įverčiai, o ne automatinė produkcinės būsenos patikra. Jei dokumente
įverčio nėra, pateikiama atliktų ir likusių darbų būsena.

## Aktyvūs ir būsimi darbai

| Dokumentas | Dabartinis vaizdas / artimiausias atviras klausimas | Įvertis |
|---|---|---:|
| [Katalogo filtravimas ir refresh](KATALOGO_FILTRAVIMO_IR_REFRESH_SANTRAUKA.md) | DB refresh incidentas išspręstas; dar reikia patikrinti migracijos VPS būseną, filtrų ir facetų tikslumą, API cache bei sąsają. | **20/100** (paskutinis formalus filtravimo įvertis) |
| [Katalogo rinkimo eilė](KATALOGO_RINKIMO_EILES_PLANAS.md) | Dviejose pakartotinai patikrintose kategorijose srauto ir pagrindinio tinklelio ID aibės sutapo tiksliai (971 ir 794 ID); deklaruotas `expectedTotal` abiem atvejais buvo 27 didesnis. Selektoriaus pataisa nepagrįsta; nauji srauto atsakymai buvo HTTP 200, be 403/429. | ID palyginimas ir sprendimas baigti; pataisa bei leidimas nereikalingi, todėl 24 val. stebėjimo po leidimo sąlyga netaikoma |
| [Gyva rinkimo patikra](RINKIMO_PATIKRA_20260927.md) | Vieno URL srauto ir natūralaus slinkimo palyginimas; platesnė aprėptis ir metadata timeout priežastis dar nepatvirtintos. | Diagnostika atlikta; pakeitimų planas atviras |
| [Katalogo atnaujinimo fazių matavimas](FAZIU_TRUKMES_MATAVIMO_PLANAS.md) | Fazių žurnalavimo migracija pritaikyta ir patikrinta; plane dar neužfiksuoti 3 natūralūs sėkmingi ciklai ir lėčiausios fazės analizė. | Žurnalavimas atliktas; matavimo priėmimas atviras |
| [Dirbtinio intelekto integravimas](DIRBTINIO_INTELEKTO_INTEGRAVIMAS_I_PROJEKTA.md) | Schema ir Worker kodas parengti, ribotas paleidimas įvyko (Usage eksporte 329 užklausos); dar reikia tikslumo, Costs, DB būsenos ir viešo katalogo filtrų patikros. | Dalinis įgyvendinimas; MVP nepriimtas |
| [Telegram alertų publikavimo planas](TELEGRAM_ALERTU_PLANAS.md) | Versijavimo kodas įgyvendintas; produkcinė migracija, rollout ir realių ciklų priėmimas nepatvirtinti. | **57/100** |
| [Techninių darbų planas](TECHNINIU_DARBU_PLANAS.md) | Admin dashboard, raw payload archyvo uždarymas ir mažesnis backlog; read modelio stabilizavimas baigtas, inkrementinis modelis sąlyginis. | **45/100** |
| [Katalogo sync ir VPS monitoriaus pataisos](docs.md) | Sync atsparumas ir monitoriaus pataisos įgyvendintos kode; dokumente dar nepažymėtas VPS monitoriaus rollout ir pirmo naujo sync rezultatas. | Kodas patikrintas; rollout atviras |
| [VPS stebėsenos plėtra](PASLAUGOS_PRAPLETIMAS.md) | Inventorizacija ir Prometheus, Grafana, Node Exporter konfigūracija parengta; žurnale minimas 3 konteinerių paleidimas, bet priėmimas nepatvirtintas, o viršutinė būsena neatnaujinta. | Diegimo būsena dokumente prieštaringa; priėmimas atviras |

## Užbaigtas etapas ir techninės nuorodos

| Dokumentas | Paskirtis / likusi riba | Būsena |
|---|---|---:|
| [Supabase → VPS migracijos užbaigimas](MIGRACIJOS_UZBAIGIMAS.md) | Produkcinio perjungimo santrauka ir rollback runbook; yra nebaigtų uždarymo punktų. | **100/100** pagal antraštę; dokumentas neuždarytas |
| [ABOUT YOU duomenys ir atributai](ABOUTYOU_DUOMENU_ATRIBUTAI.md) | Produktų gavimo, saugomų atributų, proceso schemos ir žinomų duomenų spragų analizė. | Analizė parengta; spragos aprašytos |
| [Rinkimo diagnostika ir pataisos](RINKIMO_DIAGNOSTIKA.md) | 2026-09-20 klaidos, testai ir VPS migracijos patikra; rinkiklio produkcinis rezultatas dokumente nepatvirtintas. | Diagnostika atlikta; diegimo patikra atvira |
| [PostgreSQL Exporter įdiegimas](POSTGRESQL_EXPORTER_IDIEGIMAS.md) | PostgreSQL metrikų, privataus exporter ryšio ir Grafana dashboard instrukcija. | Metrikų rinkimas patvirtintas; dashboard importas liko |
| [AI darbo žurnalas](AI_DARBO_ZURNALAS.md) | Darbų be atskiro teminio plano įrašai; pirmasis dokumentuotojo agento TODO užbaigtas. | 1/1 įrašytas TODO atliktas |

## Pagalbinė patikra

| Failas | Paskirtis | Būsena |
|---|---|---|
| [2026-09-27 katalogo patikros SQL](KATALOGO_PATIKRA_20260927.sql) | Tik skaitoma target dalių ir paskutinių eilės užduočių inventorizacija, susijusi su gyva rinkimo patikra. | Patikros plane nurodyta kaip neįvykdyta |

## Dokumentų gyvavimo taisyklė

1. Naujas didesnis darbas aprašomas atskirame plane šiame kataloge.
2. Plane nurodomi atlikti darbai, likę priėmimo kriterijai ir progreso įvertis, jei jį galima pagrįsti.
3. Užbaigus darbą, ilgalaikės architektūrinės žinios perkeliamos į nuolatinį dokumentą.
4. Baigtas planas gali būti pašalintas, kai jo svarbios išvados perkeltos; istorija lieka Git.
5. `TURINYS.md` atnaujinamas kartu su kiekvienu plano sukūrimu, uždarymu ar trynimu.
