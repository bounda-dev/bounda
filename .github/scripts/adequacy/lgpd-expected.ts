// What the ANPD's page on international transfers says behind `LGPD_ADEQUATE_COUNTRIES`, as Bounda
// last read it, in Portuguese. Update it with them when the page changes.
import { LGPD_ADEQUATE_COUNTRIES } from "../../../packages/core/src/modules/lgpd-transfer.ts";
import { type CountryCode, EEA_COUNTRIES } from "../../../packages/core/src/modules/recipient.ts";
import type { LgpdExpected } from "./lgpd-compare.ts";

// The sentences that recognise a country, word for word. Resolution CD/ANPD 32/2026 recognises the
// European Union as an international organisation, and its article 1 takes in Iceland, Liechtenstein
// and Norway.
const RECOGNITIONS: ReadonlyMap<string, readonly CountryCode[]> = new Map(
  [
    "Até o momento, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução nº 32/2026.",
    "Até o momento, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução n. 32/2026.",
    "Quanto à emissão de Decisão de Adequação, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução n. 32/2026.",
  ].map((sentence) => [sentence, EEA_COUNTRIES]),
);

// The others that could, word for word, which recognise none.
const OTHER_SENTENCES: readonly string[] = [
  "A Resolução CD/ANPD nº 19, de 23 de agosto de 2024 (Regulamento de Transferência Internacional de Dados), estabelece procedimentos e regras aplicáveis à transferência internacional de dados pessoais, em conformidade com as disposições da Lei Geral de Proteção de Dados Pessoais (Lei nº 13.709, de 2018) e do Regimento Interno da Autoridade Nacional de Proteção de Dados (ANPD).",
  "Decisões de adequação",
  "Decisões emitidas pela ANPD que reconhecem determinados países ou organismos internacionais como possuidores de um nível de proteção de dados pessoais equivalente ao exigido pela legislação brasileira.",
  "Quando uma decisão de adequação é emitida, as transferências internacionais de dados para esses países ou organizações podem ocorrer sem a necessidade de mecanismos adicionais de transferência internacional.",
  "Referem-se a cláusulas-padrão contratuais aprovadas por países estrangeiros ou organismos internacionais que podem ser reconhecidos pela ANPD como equivalentes às cláusulas-padrão contratuais brasileiras Uma vez consideradas equivalentes, e observadas eventuais condicionantes estabelecidas pela ANPD, agentes de tratamento podem utilizar essas cláusulas em suas transferências internacionais de dados sem a necessidade de utilização das cláusulas-padrão contratuais do Anexo II do Regulamento.",
  "A Procuradoria Federal Especializada da ANPD emite um parecer sobre a adequação, e o Conselho Diretor delibera sobre sua aprovação.",
  "As decisões podem ser revisadas ou revogadas conforme mudanças nas condições do país ou organismo internacional, garantindo contínua conformidade com a LGPD.",
  "Caso aprovadas, as cláusulas serão reconhecidas por meio de resolução e publicadas no sítio eletrônico da ANPD, tornando-se válidas para transferências internacionais de dados, desde que observadas as condições estabelecidas pela decisão do Conselho Diretor.",
  "Até o momento, nenhuma cláusula-padrão contratual equivalente foi reconhecida pelo Conselho Diretor da ANPD.",
  "O que é a Resolução CD/ANPD Nº 19/2024?",
  "A Resolução CD/ANPD Nº 19/2024 é o Regulamento de Transferência Internacional de Dados emitido pela ANPD que estabelece os mecanismos para a transferência internacional de dados pessoais em conformidade com a LGPD.",
  "Este Regulamento dispõe sobre as cláusulas-padrão contratuais, as cláusulas-padrão contratuais equivalentes, as cláusulas contratuais específicas, as normas corporativas globais e as decisões de adequação.",
  "Como posso saber se um país tem uma decisão de adequação emitida pela ANPD?",
  "A ANPD publicará neste site uma lista dos países e organismos internacionais que receberam decisões de adequação pelo Conselho Diretor.",
  "Esta lista será constantemente atualizada, permitindo que os agentes de tratamento verifiquem se a transferência internacional de dados pessoais para um determinado país está coberta por uma decisão de adequação. coberta por uma decisão de adequação.",
  "Conforme outras decisões como essa forem emitidas, este site será atualizado para conter a listagem dos países considerados adequados.",
  "Assim como no caso das decisões de adequação, esta lista será constantemente atualizada.",
  "As decisões de adequação emitidas por outros países são válidas no Brasil?",
  "Decisões de adequação emitidas por outros países não são válidas para o Brasil.",
  "Não obstante, informações e análises que constam dessas decisões poderão eventualmente ser consideradas como subsídio para a emissão de decisões de adequação pela ANPD.",
  "Finalmente, a emissão de decisões de adequação (art. 13) somente pode ser solicitada por órgãos ou entidades públicas.",
  "Vale mencionar que os procedimentos de emissão de decisão de adequação (art. 13) ou de aprovação de cláusulas equivalentes (art. 18) também poderão ser instaurados de ofício pela ANPD, por decisão do Conselho Diretor.",
  "Relação das Cláusulas Contratuais Específicas, das Cláusulas-Padrão Equivalentes, das Normas Corporativas Globais e das Decisões de Adequação aprovadas pela ANPD (Art. 31 RTCD).",
];

export const LGPD_SENTENCES: LgpdExpected["sentences"] = new Map([
  ...RECOGNITIONS,
  ...OTHER_SENTENCES.map((sentence): [string, readonly CountryCode[]] => [sentence, []]),
]);

export const LGPD_EXPECTED: LgpdExpected = {
  countries: LGPD_ADEQUATE_COUNTRIES,
  sentences: LGPD_SENTENCES,
};
