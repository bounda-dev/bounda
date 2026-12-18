import type { PersonalDataChange, PersonalDataChangePreview } from "@bounda-dev/core";

export interface FormatPersonalDataChangeFunction {
  (change: PersonalDataChange): string;
}

const ERASED_BY: Readonly<Record<PersonalDataChange["erasedBy"][number], string>> = {
  requested: "a forgetting on request",
  objection: "an objection",
  tenant: "the tenant's",
};

const listed = (names: readonly string[]): string =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`;

/**
 * What one category keeps for less than the database accepted, or of the fields moved to it, as
 * `bounda personal-data changes` and `bounda status` print it.
 */
export const formatPersonalDataChange: FormatPersonalDataChangeFunction = ({
  category,
  acceptedAt,
  retention,
  erasedBy,
  moved,
}) =>
  `${category}  ${moved === null ? "" : `takes ${moved.fields.join(", ")} from ${moved.from}: `}${[
    ...(retention === null
      ? []
      : [
          retention.accepted === null
            ? `kept ${retention.declared}, where it was kept without end`
            : `kept ${retention.declared} instead of ${retention.accepted}`,
        ]),
    ...(erasedBy.length === 0
      ? []
      : [`no longer kept past ${listed(erasedBy.map((by) => ERASED_BY[by]))}`]),
  ].join(", ")} (in force since ${acceptedAt})`;

export interface FormatPreviewFunction {
  (change: PersonalDataChangePreview): string;
}

const counted = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;

/**
 * What accepting one change destroys, as `bounda personal-data changes` prints it under the change.
 */
export const formatPreview: FormatPreviewFunction = ({ persons, restricted, recipients }) => {
  const now = persons === 0 ? "no one's data now" : `the data of ${counted(persons, "person")} now`;
  const told = recipients
    .map(({ port, implementation, persons: of }) => `${port}.${implementation} of ${of}`)
    .join(", ");
  return [
    `once accepted, destroys ${now}${told === "" ? "" : `, telling ${told}`}`,
    ...(restricted === 0
      ? []
      : [`that of ${counted(restricted, "restricted person")} once their restriction is lifted`]),
  ].join("; ");
};
