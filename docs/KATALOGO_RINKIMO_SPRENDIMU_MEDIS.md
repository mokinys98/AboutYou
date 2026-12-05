# Katalogo rinkimo sprendimų medis

Sekame pataisą, kuri užbaigiant rinkimą atskiria ABOUT YOU pirminį `expected_total` nuo patvirtinto matomų prekių kiekio. Pirmas produkcinės patikros tikslas yra **Sportas – Sportiniai batai**.

**Būsena 2026-12-05.** TODO 4 užbaigtas. Sportinių batų tikslas po pataisos turėjo 22 sėkmingus ciklus ir 0 dalinių. Bendroje eilėje 55 iš 65 aktyvių tikslų per 7 dienas turėjo sėkmingą ciklą. TODO 5 skirtas likusiems rinkimo sutrikimams.

## Eigos kontrolinis sąrašas

- [x] **TODO 1. Nustatyti priežastį.** Foniniame bandyme gauti 932 unikalūs ID, pirminis skaitiklis rodė 958, o matomų prekių skaitiklis dešimtyje atsakymų rodė 936.
- [x] **TODO 2. Paruošti ir išbandyti pataisą.** Rinkiklis praleidžia reklamas, rekomendacijas ir progreso blokus. Patvirtintas matomų prekių kiekis gali būti naudojamas natūraliai pasibaigusiam srautui įvertinti pagal 99 % ribą.
- [x] **TODO 3a. Patikrinti VPS DB sąsają.** 2026-11-29 skaitymo patikra patvirtino abi užbaigimo funkcijas ir numatytas vykdymo teises.
- [x] **TODO 3b. Patikrinti, kurią kodo versiją paleidžia GitHub Actions.** Penki tikrinti `main` paleidimai sėkmingai baigėsi su pataisos commit `261def3`. [Patikrintas paleidimas](https://github.com/mokinys98/AboutYou/actions/runs/47507151865)
- [x] **TODO 4a. Patikrinti naujausią sportinių batų ciklą VPS.** 2026-12-05 08:24 ciklas baigėsi `success`, užduotis `completed` iš pirmo bandymo. Pirminis kiekis 1122, užbaigimui naudotas kiekis 1100, surinktos 1096 prekės (99,64 %).
- [x] **TODO 4b. Patvirtinti apsaugą.** Sportinių batų cikle abu laukai `reconciliation_eligible` ir `reconciled_missing` buvo `false`. Tą patį patvirtino visos 884 užbaigtos užduotys, kurių užbaigimui naudotas kiekis buvo mažesnis už pirminį.
- [x] **TODO 4c. Įvertinti poveikį kitiems tikslams.** Septynių dienų aprėptis pakilo nuo 20 iš 65 iki 55 iš 65 (84,6 %). Alternatyvus kiekis naudotas 47 tikslų užduotyse. Likusios klaidos surašytos toliau.

## Sprendimų šakos

- [ ] **Naujas ciklas dar neprasidėjo.** Patikrinti paskutinio ciklo laiką, šešių valandų kadenciją ir GitHub paleidimus.
- [x] **Naujas ciklas `success`, o `completion_total < expected_total`.** Ši šaka patvirtinta sportiniams batams. Abu apsaugos laukai `false`.
- [ ] **Naujas ciklas `success`, o abu kiekiai vienodi.** Įprastas rinkimas veikia. Matomų prekių taisyklę patikrinti cikle, kuriame šaltinio skaitikliai skiriasi.
- [x] **Kiti tikslai vis dar baigiasi `partial`.** Pagal paskutinę klaidą nustatytos tolesnės diagnostikos šakos.
  - [x] **TODO 5a. Diagnozuoti prekių skaičiaus neatitikimą.** Foniniu režimu palyginti 10 šaltinio srautų su įprastai užkrautu pagrindiniu tinkleliu. Septyniose imtyse ID aibės sutapo, trijose vienodi kiekiai slėpė skirtingus ID.
    - [x] **Sutampa visi ID.** Vietinis darbuotojo pakeitimas leidžia patvirtinti trumpesnį srautą, kai pagrindinio tinklelio naršyklės užklausos užsibaigia sėkmingai ir sutampa visos prekių ID. Taikoma iki 800 prekių per papildomas 30 sekundžių. Nematytų prekių išjungimas šiuo atveju negalimas.
    - [x] **Patikrinti pakeitimą su gyva parduotuve.** Toje pačioje foninės naršyklės sesijoje tiksliai sutapo „Pirštinių“ 51 ID (2 atsakymai), „Kaklaraiščių ir aksesuarų“ 149 ID (6 atsakymai), „Berankovių marškinėlių“ 360 ID (13 atsakymų) ir „Premium džinsų“ 493 ID (17 atsakymų). Pirštinių užbaigimui panaudota 51, išsaugant pirminį 56 ir `reconciliation_eligible = false`. Jei parduotuvė pradeda kelis srautus ir negalima patvirtinti vienos sekos, patikra baigiasi be patvirtinimo.
    - [ ] **Patvirtinti produkcinį paleidimą.** Žurnale ieškoti `catalog_queue_native_grid_checked` su `matched: true`, užduoties įraše tikrinti `completion_total` ir `reconciliation_eligible = false`.
    - [x] **Nustatyti, kur atsiranda „Paltų“ ID skirtumas.** Pakartotinėje patikroje natūraliai pasibaigęs parduotuvės serverio srautas ir matomas tinklelis turėjo tuos pačius 584 ID. Tiesioginiame rinkiklio sraute taip pat buvo 584 ID, tačiau kiekvienoje aibėje buvo po 6 ID, kurių nebuvo kitoje. Skirtumas jau buvo serverio atsakymuose. „Berankovių marškinėlių“ ir „Premium džinsų“ ID vėliau sutapo.
    - [ ] **Kai tiesioginis srautas parenka kitus ID.** Patikrinti, kuriame puslapyje ir kokiomis užklausos sąlygomis keičiasi prekių rinkinys. Įvertinti, ar darbuotojas gali rinkti pilnus prekių duomenis iš patvirtinto įprasto parduotuvės srauto. Dabartinė taisyklė „Paltų“ bandymą atmeta.
  - [x] **TODO 5b. Paruošti „Aksesuarų“ skaidymą.** Naujausias VPS ciklas užsiblokavo po penkto bandymo su pirminiu kiekiu 16 207 ir vienos užduoties riba 15 000. Dvi kainų dalys atskirai surinko 7 848 ir 8 970 ID. Jų sąjunga turėjo 16 154 ID, iš kurių 664 buvo abiejose dalyse. Pagrindinio srauto kontrolinėje 15 000 ID imtyje rasti 14 972 sutapimai (99,81 %). 28 ID buvo tik pagrindinio srauto imtyje. Visų 28 kainos pateko į bent vieną intervalą. Visos kategorijos ID tapatybė lieka nepatvirtinta.
    - [x] **Patikrinti skaidymo apsaugas vietoje.** Abu intervalai telpa į limitą ir atskirai pasiekė esamą 99 % užbaigimo ribą. Naujas darbuotojas išjungia dingusių prekių sutikrinimą kainos dalims. SQL nekeičia aktyvaus ciklo ir pakartotinai taikomas nesukuria naujų dalių.
    - [ ] **Pritaikyti po darbuotojo diegimo ir patikrinti VPS.** Laukiamas manifestas turi dvi aktyvias kainų dalis ir išjungtą `root`. Po naujo ciklo abi dalys turi būti `completed`, ciklas `success`, o `reconciled_missing` turi likti `false`. [Migracija](../supabase/migrations/20261205102329_partition_mens_accessories_by_price.sql) · [Skaitymo patikra](../supabase/tests/verify_accessories_price_parts_read_only.sql)
  - [x] **TODO 5c. Sutvarkyti laukimą, kai trūksta `nextState`.** Rinkiklis palaukia pradinių prekių arba tęsinio, kai žinomas vien skaitiklis, ir atpažįsta sėkmingai pasibaigusį vieno atsakymo srautą. 2026-12-05 foninėje „Lacoste“ patikroje abu srautai surinko tuos pačius 40 ID. Ankstesnių dviejų protarpinių klaidų priežastis dar atvira.
  - [x] **Rinkimo eilės patikimumas vietoje.** Darbuotojas tikrina likusį laiką prieš imdamas naują užduotį ir prašo atnaujinti viešo katalogo skaitymo modelį, jei prieš vėlesnę klaidą jau įrašyta prekių. Užklausa siunčiama ir tada, kai pakartotas puslapio įrašymas patvirtina ankstesnį įrašą, grąžindamas nulį naujų eilučių.
  - [ ] **Patikrinti eilę po diegimo.** Patikrinti, ar naujuose darbuotojo žurnaluose išnyko užduotys, kurių biudžetas baigėsi dar prieš pradedant rinkimą, ir ar atnaujinimas užsakomas po dalinio įrašymo.
  - [ ] **Jei grįš PostgreSQL `57014`.** Susieti užduoties ID su DB operacija. Patikrintame laikotarpyje po pataisos tarp užblokuotų užduočių šios klaidos nebuvo.

## Produkcinės patikros žurnalas

- **2026-11-29 17:46** VPS užbaigta pirma užduotis su alternatyviu matomų prekių kiekiu.
- **2026-11-29 21:34** užbaigtas pirmas sėkmingas sportinių batų ciklas po pataisos.
- **2026-12-05 12:04** VPS skaitymo patikra užfiksavo 1 206 sėkmingus ir 172 dalinius ciklus nuo pirmos užbaigtos užduoties su alternatyviu kiekiu. Grafana taisyklės įvestis DB buvo 84,6 %, virš 80 % ribos.
- **2026-12-05 12:21** „Aksesuarų“ pagrindinis ciklas baigėsi `partial`. VPS patikra parodė 15 546 unikalius ID per penkis bandymus. Tada aktyvi buvo tik `root` dalis.
- **2026-12-05 12:29** Pakartojus Grafana metrikų VPS užklausą, aprėptis liko 55 iš 65. Per paskutinę valandą užduočių su `statement timeout` paskutine klaida buvo 0. Publikavimo eilėje laukiančių versijų 0, per 30 minučių publikavimo klaidų 0, ilgiausias publikavimas truko 180 s. Skaitymo lentelės heap buvo apie 0,99 GiB.

### 2026-12-05 foninis parduotuvės palyginimas

| Tikslas arba dalis | Pirminis skaitiklis | ID sraute | ID tinklelyje | Tik tinklelyje |
|---|---:|---:|---:|---:|
| Pirštinės | 56 | 51 | 51 | 0 |
| Kaklaraiščiai ir aksesuarai | 162 | 149 | 149 | 0 |
| Berankoviai marškinėliai | 384 | 359 | 359 | 4 |
| Paltai | 614 | 584 | 584 | 5 |
| Hackett London | 68 | 61 | 61 | 0 |
| Lacoste | 44 | 40 | 40 | 0 |
| Premium džinsai | 517 | 493 | 493 | 4 |
| Premium treningai | 39 | 36 | 36 | 0 |
| Streetwear treningai | 40 | 37 | 37 | 0 |
| Gant | 385 | 364 | 364 | 0 |

Tarp trijų imčių ID, rastų tik tinklelyje, visos 13 prekių jau turėjo aktyvius VPS DB įrašus. Šių kategorijų užbaigimą reikia vertinti pagal to ciklo ID įrodymus.

## Patikros šaltiniai

- [VPS skaitymo patikros SQL](../supabase/tests/verify_catalog_visible_product_totals_read_only.sql)
- [Katalogo rinkimo eilės planas](KATALOGO_RINKIMO_EILES_PLANAS.md)
