import type { PersonalDataChange } from "@bounda-dev/core";

export interface FormatPersonalDataChangeFunction {
  (change: PersonalDataChange): string;
}

const ERASED_BY: Readonly<Record<PersonalDataChange["erasedBy"][number], string>> = {
  requested: "a forgetting on request",
  objection: "an objection",
};

/**
 * What one category keeps for less than the database accepted, as `bounda personal-data changes`
 * and `bounda status` print it.
 */
export const formatPersonalDataChange: FormatPersonalDataChangeFunction = ({
  category,
  acceptedAt,
  retention,
  erasedBy,
}) =>
  `${category}  ${[
    ...(retention === null
      ? []
      : [
          retention.accepted === null
            ? `kept ${retention.declared}, where it was kept without end`
            : `kept ${retention.declared} instead of ${retention.accepted}`,
        ]),
    ...(erasedBy.length === 0
      ? []
      : [`no longer kept past ${erasedBy.map((by) => ERASED_BY[by]).join(" or ")}`]),
  ].join(", ")} (in force since ${acceptedAt})`;
