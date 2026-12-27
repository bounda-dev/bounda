// What annex 1 to the Swiss Data Protection Ordinance holds behind `FADP_ADEQUATE_COUNTRIES` and
// `FADP_PARTIAL_ADEQUACY`, as Bounda last read it, in German. Update it with them when the annex
// changes.
import {
  FADP_ADEQUATE_COUNTRIES,
  FADP_PARTIAL_ADEQUACY,
  type FadpAdequateCountry,
  type FadpPartiallyAdequateCountry,
} from "../../../packages/core/src/modules/fadp-transfer.ts";
import { COUNTRY_CODES, type CountryCode } from "../../../packages/core/src/modules/recipient.ts";
import { type NameIndex, nameIndex } from "./entry.ts";
import type { FadpExpected } from "./fadp-compare.ts";

// Territories with a code of their own that the annex does not name: Bounda takes each for adequate
// with the country it belongs to.
export const FADP_TERRITORIES: Readonly<Partial<Record<FadpAdequateCountry, FadpAdequateCountry>>> =
  {
    AX: "FI",
    GF: "FR",
    GP: "FR",
    MF: "FR",
    MQ: "FR",
    RE: "FR",
    YT: "FR",
  };

export const FADP_NAMED_COUNTRIES: readonly CountryCode[] = [
  ...FADP_ADEQUATE_COUNTRIES.filter((country) => FADP_TERRITORIES[country] === undefined),
  ...(Object.keys(FADP_PARTIAL_ADEQUACY) as FadpPartiallyAdequateCountry[]),
];

// Names the annex uses where Unicode's German name differs.
export const FADP_ALIASES: Readonly<Record<string, CountryCode>> = {};

const germanNames = new Intl.DisplayNames(["de"], { type: "region" });

export const FADP_INDEX: NameIndex = nameIndex({
  countries: COUNTRY_CODES,
  aliases: FADP_ALIASES,
  organisations: [],
  namesOf: (code) => [germanNames.of(code) ?? code],
});

// The words beside a country, exactly: they say whom its entry covers, and make it partial.
export const FADP_CONDITIONS: Readonly<Record<FadpPartiallyAdequateCountry, string>> = {
  CA: "Ein angemessener Datenschutz gilt als gewährleistet, wenn das kanadische Bundesgesetz «Loi sur la protection des renseignements personnels et les documents électroniques» vom 13. April 2000 [Der Text des kanadischen Bundesgesetzes ist abrufbar unter https://laws-lois.justice.gc.ca/eng/acts/p-8.6/FullText.html .] im privaten Bereich oder das Gesetz einer kanadischen Provinz, das diesem Bundesgesetz weitgehend entspricht, zur Anwendung gelangt. Das Bundesgesetz gilt für Personendaten, die im Rahmen kommerzieller Tätigkeiten beschafft, bearbeitet oder bekanntgegeben werden, unabhängig davon, ob es sich um Organisationen wie Vereine, Personengesellschaften, Einzelpersonen oder Gewerkschaften oder bundesrechtlich geregelte Unternehmen wie Anlagen, Werke, Unternehmen oder Geschäftstätigkeiten, die in die Gesetzgebungskompetenz des kanadischen Parlaments fallen, handelt. Die Provinzen Québec, British Columbia und Alberta haben ein Gesetz erlassen, das dem Bundesgesetz weitgehend entspricht; die Provinzen Ontario, New Brunswick, Neufundland und Labrador und Neuschottland haben ein Gesetz erlassen, das im Bereich der Gesundheitsdaten diesem Gesetz weitgehend entspricht. In allen kanadischen Provinzen gilt das Bundesgesetz für alle Personendaten, die von bundesrechtlich geregelten Unternehmen beschafft, bearbeitet oder bekanntgegeben werden, einschliesslich der Daten über Angestellte dieser Unternehmen. Das Bundesgesetz gilt auch für Personendaten, die im Rahmen kommerzieller Tätigkeiten in eine andere Provinz oder in ein anderes Land übermittelt werden.",
  US: "Für Personendaten, die von Organisationen bearbeitet werden, die gemäss den Grundsätzen des Datenschutzrahmens zwischen der Schweiz und den USA [Die Grundsätze sind abrufbar unter: www.dataprivacyframework.gov/s/framework-text?tabset-c1491=3 .] zertifiziert sind, gilt ein angemessenes Schutzniveau als gewährleistet, und zwar aufgrund der Garantien, die durch die Durchführungsverordnung 14086 vom 7. Oktober 2022 [Das Exekutivdekret 14086 ist abrufbar unter: www.state.gov/executive-order-14086- policy-and-procedures/ .], die Vorschrift über das Gericht zur Datenschutzüberprüfung des Generalstaatsanwalts der Vereinigten Staaten vom 7. Oktober 2022 [Die Vorschrift ist abrufbar unter: www.federalregister.gov/documents/2022/10/14/ 2022-22234/data-protection-review-court .] und der Richtlinie 126 der Nachrichtendienstgemeinschaft (Verfahren für die Umsetzung für den Beschwerdemechanismus im Bereich der Nachrichtendienste gemäss Durchführungsverordnung 14086), die vom Büro der Direktorin des Nationalen Nachrichtendienstes am 6. Dezember 2022 [Die Richtlinie ist abrufbar unter: www.dni.gov/files/documents/ICD/ ICD_126-Implementation-Procedures-for-SIGINT-Redress-Mechanism.pdf .] erstellt wurde, gewährt werden sowie aufgrund der Ernennung der Schweiz am 7. Juni 2024 [Die Ernennung ist abrufbar unter: www.justice.gov/opcl/media/1355326/dl?inline .] als Staat, der vom zweistufigen Beschwerdemechanismus einschliesslich des Zugangs zum Gericht zur Datenschutzüberprüfung profitiert.",
};

// What the annex says outside its table, word for word, with the act that last amended it. One to
// three asterisks after a name lead to its notes, which are on cooperation between police
// authorities, outside what Bounda declares.
export const AROUND_THE_TABLE =
  "Anhang 1 [Bereinigt gemäss Ziff. I der V vom 14. Aug. 2024, in Kraft seit 15. Sept. 2024 (AS 2024 435).] (Art. 8 Abs. 1) Staaten, Gebiete, spezifische Sektoren in einem Staat und internationale Organe mit einem angemessenen Datenschutz * Die Beurteilung der Angemessenheit des Datenschutzes schliesst die Bekanntgabe vonPersonendaten nach der Richtlinie (EU) 2016/680 [Richtlinie (EU) 2016/680 des Europäischen Parlaments und des Rates vom 27. April 2016 zum Schutz natürlicher Personen bei der Verarbeitung personenbezogener Daten durch die zuständigen Behörden zum Zwecke der Verhütung, Ermittlung, Aufdeckung oder Verfolgung von Straftaten oder der Strafvollstreckung sowie zum freien Datenverkehr und zur Aufhebung des Rahmenbeschlusses 2008/977/JI des Rates, Fassung gemäss ABl. L 119 vom 4.5.2016, S. 89.] mit ein. ** Die Beurteilung der Angemessenheit des Datenschutzes schliesst die Bekanntgabe von Personendaten gemäss einem Durchführungsbeschluss der Europäischen Kommission, mit welchem die Angemessenheit des Datenschutzes nach der Richtlinie (EU) 2016/680 festgestellt wird, mit ein. *** Die Beurteilung der Angemessenheit des Datenschutzes schliesst die Bekanntgabe von Personendaten im Rahmen der von der Richtlinie (EU) 2016/680 vorgesehenen Zusammenarbeit nicht mit ein.";

export const FADP_EXPECTED: FadpExpected = {
  countries: FADP_NAMED_COUNTRIES,
  conditions: FADP_CONDITIONS,
  around: AROUND_THE_TABLE,
};
