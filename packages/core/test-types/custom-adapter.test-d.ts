import type {
  CcpaRecipient,
  FadpRecipient,
  GdprRecipient,
  LgpdRecipient,
  RecipientLaws,
  UkGdprRecipient,
} from "@bounda-dev/core";
import type {
  AcceptedField,
  AcceptedFieldPlace,
  DeclaredRecipient,
  Disclosure,
  EndedMove,
  EventStore,
  ForgottenRecipient,
  IdempotencyStore,
  IsRetainedKeyFunction,
  KeyOrigin,
  LedgerDisclosure,
  LineageName,
  LineageRole,
  ListRetainedArgs,
  NextRetainedHoldEndArgs,
  PersonalKeyStore,
  PersonsOfArgs,
  ReadByPersonArgs,
  RecipientPort,
  RecipientStore,
  RecipientSummary,
  RecordedPersonalMarks,
  RecordLineageArgs,
  ResealedSubscriberFailure,
  ResealIdempotencyRecordArgs,
  Storage,
  StorageTransaction,
  StoredDisclosure,
  StoredPersonalKey,
  SubscriberFailureStore,
  SupersedingKey,
} from "@bounda-dev/core/adapter";
import { isRetainedKey } from "@bounda-dev/core/adapter";
import { describe, expectTypeOf, it } from "vitest";

describe("an adapter of your own", () => {
  it("keeps a set of marks recorded before Bounda kept what its schemas hold, as one without holds", () => {
    expectTypeOf<{
      readonly person: null;
      readonly fields: readonly ["email"];
      readonly categories: { readonly email: "default" };
    }>().toExtend<RecordedPersonalMarks>();
    expectTypeOf<RecordedPersonalMarks["holds"]>().toEqualTypeOf<readonly string[] | undefined>();
    expectTypeOf<
      Parameters<EventStore["recordMarks"]>[0]["marks"][number]["marks"]
    >().toEqualTypeOf<RecordedPersonalMarks | null>();
  });

  it("keeps the names of every lineage, which it records and reads back whole", () => {
    expectTypeOf<EventStore["lineageNames"]>().toEqualTypeOf<
      () => Promise<readonly LineageName[]>
    >();
    expectTypeOf<EventStore["recordLineage"]>().toEqualTypeOf<
      (args: RecordLineageArgs) => Promise<void>
    >();
    expectTypeOf<RecordLineageArgs["names"]>().toEqualTypeOf<readonly LineageName[]>();
    expectTypeOf<LineageName>().toEqualTypeOf<{
      readonly kind: string;
      readonly scope: string;
      readonly name: string;
      readonly identity: string;
      readonly role: LineageRole;
    }>();
    expectTypeOf<LineageRole>().toEqualTypeOf<"current" | "former" | "merged" | "retired">();
  });

  it("names the recipient store its storage and its transactions hold", () => {
    expectTypeOf<Storage["recipients"]>().toEqualTypeOf<RecipientStore>();
    expectTypeOf<StorageTransaction["recipients"]>().toEqualTypeOf<RecipientStore>();
  });

  it("names the subscriber failure store its storage and its transactions hold", () => {
    expectTypeOf<Storage["subscriberFailures"]>().toEqualTypeOf<SubscriberFailureStore>();
    expectTypeOf<
      StorageTransaction["subscriberFailures"]
    >().toEqualTypeOf<SubscriberFailureStore>();
  });

  it("names every type the recipient store's methods take and give", () => {
    expectTypeOf<RecipientStore["disclose"]>().toEqualTypeOf<
      (disclosures: readonly Disclosure[], at: string) => Promise<readonly Disclosure[]>
    >();
    expectTypeOf<RecipientStore["disclosures"]>().returns.toEqualTypeOf<
      Promise<readonly StoredDisclosure[]>
    >();
    expectTypeOf<RecipientStore["declare"]>().parameters.toEqualTypeOf<
      [ports: readonly RecipientPort[], position: number, at: string]
    >();
    expectTypeOf<RecipientStore["declared"]>().returns.toEqualTypeOf<
      Promise<readonly DeclaredRecipient[]>
    >();
    expectTypeOf<RecipientStore["summary"]>().returns.toEqualTypeOf<
      Promise<readonly RecipientSummary[]>
    >();
    expectTypeOf<RecipientStore["personsOf"]>().parameters.toEqualTypeOf<[args: PersonsOfArgs]>();
    expectTypeOf<StoredDisclosure>().toMatchTypeOf<Disclosure>();
  });

  it("keeps what each law said of a disclosure's and a count's recipient, as the ledger does", () => {
    expectTypeOf<RecipientLaws>().toEqualTypeOf<{
      readonly gdpr?: GdprRecipient;
      readonly "uk-gdpr"?: UkGdprRecipient;
      readonly fadp?: FadpRecipient;
      readonly lgpd?: LgpdRecipient;
      readonly ccpa?: CcpaRecipient;
    }>();
    expectTypeOf<Disclosure["laws"]>().toEqualTypeOf<RecipientLaws>();
    expectTypeOf<ForgottenRecipient["laws"]>().toEqualTypeOf<RecipientLaws>();
    expectTypeOf<LedgerDisclosure["laws"]>().toEqualTypeOf<RecipientLaws>();
    for (const moved of ["kind", "transfer"] as const) {
      expectTypeOf<Disclosure>().not.toHaveProperty(moved);
      expectTypeOf<ForgottenRecipient>().not.toHaveProperty(moved);
    }
    expectTypeOf<RecipientStore["countForgotten"]>().parameters.toEqualTypeOf<
      [counts: readonly ForgottenRecipient[]]
    >();
  });

  it("names the arguments and rows of the other stores it implements", () => {
    expectTypeOf<EventStore["readByPerson"]>().parameters.toEqualTypeOf<[args: ReadByPersonArgs]>();
    expectTypeOf<IdempotencyStore["reseal"]>().parameters.toEqualTypeOf<
      [args: ResealIdempotencyRecordArgs]
    >();
    expectTypeOf<PersonalKeyStore["listRetained"]>().parameters.toEqualTypeOf<
      [args: ListRetainedArgs]
    >();
    expectTypeOf<PersonalKeyStore["nextRetainedHoldEnd"]>().parameters.toEqualTypeOf<
      [args: NextRetainedHoldEndArgs]
    >();
    expectTypeOf<PersonalKeyStore["supersede"]>().parameters.toEqualTypeOf<
      [person: string, from: StoredPersonalKey, to: SupersedingKey]
    >();
    expectTypeOf<PersonalKeyStore["noteEnded"]>().parameters.toEqualTypeOf<
      [person: string, fingerprint: string, endedMoves: readonly EndedMove[]]
    >();
    expectTypeOf<PersonalKeyStore["noteOrigins"]>().parameters.toEqualTypeOf<
      [person: string, fingerprint: string, origins: readonly KeyOrigin[]]
    >();
    expectTypeOf<SubscriberFailureStore["reseal"]>().parameters.toEqualTypeOf<
      [subscriber: string, failure: ResealedSubscriberFailure]
    >();
    expectTypeOf(isRetainedKey).toEqualTypeOf<IsRetainedKeyFunction>();
  });

  it("keeps a place of a field put before Bounda told which came from the forget ledger", () => {
    expectTypeOf<{
      readonly categories: readonly ["orders"];
      readonly acceptedAt: string;
    }>().toExtend<AcceptedFieldPlace>();
    expectTypeOf<AcceptedFieldPlace["fromLedger"]>().toEqualTypeOf<true | undefined>();
    expectTypeOf<AcceptedField["fromLedger"]>().toEqualTypeOf<true | undefined>();
  });
});
