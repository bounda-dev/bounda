import type { BoundaClient } from "../kernel/app.ts";
import type {
  PersonalDataExportAsk,
  PersonalDataExportOptions,
} from "../kernel/personal-data/export.ts";
import { personalDataExportJson } from "../kernel/personal-data/export-json.ts";

/**
 * What `personalDataExportResponse` adds to the response, and what it asks of the export.
 */
export interface PersonalDataExportResponseInit extends ResponseInit, PersonalDataExportOptions {}

/**
 * What `personalDataExportResponse` takes after the person's id, by the laws the project's
 * `bounda.personal-data.ts` names: under one, a `PersonalDataExportResponseInit`, or nothing;
 * under two or more, one with the `laws` the export is asked under.
 */
export type PersonalDataExportResponseAsk = ResponseAskFor<PersonalDataExportAsk>;

// Options the export requires make the init that carries them required.
export type ResponseAskFor<Ask extends readonly unknown[]> = Ask extends readonly [infer Asked]
  ? [init: ResponseInit & Asked]
  : [init?: PersonalDataExportResponseInit];

export interface PersonalDataExportResponseFunction {
  (
    client: Pick<BoundaClient, "streamPersonalData">,
    personId: string,
    ...init: PersonalDataExportResponseAsk
  ): Promise<Response>;
}

/**
 * A person's export as a response for a route to return: the JSON document of
 * `personalDataExportJson`, streamed as it is read, for the browser to save as
 * `personal-data.json`, never cached. A refusal rejects before the response is made, for the
 * route's error handling: `ValidationError` for an empty id, for `laws` that are not the app's,
 * each once, and, under two laws or more, for none. A failure that comes later, as
 * `ConcurrencyError` when the person's data changed while it read, cuts the body short, so what
 * the browser saved is not valid JSON.
 * `init` adds to the response, its headers over these; its `includeWithheld` opens what article
 * 15(4) holds back, for a controller who weighs it, never for the person's own download; its
 * `laws` are those the export is asked under, which an app under two laws or more names.
 *
 * ```ts
 * return personalDataExportResponse(app.as("dpo"), personId);
 * ```
 */
export const personalDataExportResponse: PersonalDataExportResponseFunction = async (
  client,
  personId,
  ...[{ includeWithheld, laws, ...init } = {}]
) => {
  const parts = await client.streamPersonalData(personId, {
    includeWithheld: includeWithheld === true,
    ...(laws === undefined ? {} : { laws }),
  });
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "content-disposition": 'attachment; filename="personal-data.json"',
    "cache-control": "no-store",
  });
  for (const [name, value] of new Headers(init.headers)) headers.set(name, value);
  return new Response(personalDataExportJson(parts), { ...init, headers });
};
