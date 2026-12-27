import { describe, expect, it } from "vitest";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  answerPlace,
  commandPlaces,
  eventPlaces,
  failurePlaces,
  letterPlaces,
  rowPlaces,
  snapshotPlace,
} from "./places.ts";

const aggregates = { storedStream: (type: string) => `stored-${type}` };

// A value opens only where it was sealed and for whom its record names, so what these say of a
// value stored is what they have to go on saying of it.
describe("where a sealed value is kept", () => {
  const event = {
    id: "e-1",
    aggregateType: "customer",
    aggregateId: "c-1",
    type: "Registered",
    person: "c-1",
  } as StoredEvent;

  it("is an event's field, for the person the event names if any", () => {
    expect(eventPlaces(aggregates, event)("email")).toEqual({
      place: ["event", "e-1", "Registered", "stored-customer", "c-1", "email"],
      named: ["c-1"],
    });
    expect(eventPlaces(aggregates, { ...event, person: null })("email").named).toEqual([]);
  });

  it("is a command's field, or one element of it, for those the command names", () => {
    const command = { dedupeKey: "d-1", type: "Remind", aggregateId: "c-1" };
    const place = ["command", "d-1", "Remind", "c-1", "email"];
    expect(commandPlaces(command)("email")).toEqual({ place, named: [] });
    expect(commandPlaces({ ...command, persons: [{ person: "c-2" }] })("email", 0)).toEqual({
      place: [...place, 0],
      named: ["c-2"],
    });
  });

  it("is the error of a dead letter or of a subscriber, for everyone its text is of", () => {
    const text = { person: "c-1", statePerson: "c-2", readPersons: ["c-3"] };
    expect(letterPlaces({ id: "l-1", ...text })("message")).toEqual({
      place: ["deadLetter", "l-1", "message"],
      named: ["c-1", "c-2", "c-3"],
    });
    expect(letterPlaces({ id: "l-1", person: null })("message").named).toEqual([]);
    expect(
      failurePlaces({ subscriber: "mail", eventId: "e-1", person: null, statePerson: "c-2" })(
        "stack",
      ),
    ).toEqual({ place: ["subscriberFailure", "mail", "e-1", "stack"], named: ["c-2"] });
  });

  it("is an answer's key, for those the answer names", () => {
    expect(answerPlace({ key: "k-1", persons: [{ person: "c-1", fingerprint: "f" }] })).toEqual({
      place: ["answer", "k-1"],
      named: ["c-1"],
    });
  });

  it("is a snapshot's version, with each person it names and the key of theirs", () => {
    expect(
      snapshotPlace(aggregates, {
        aggregateType: "customer",
        aggregateId: "c-1",
        version: 3,
        fingerprint: "s",
        persons: [
          { person: "c-1", fingerprint: "f" },
          { person: "c-2", fingerprint: null },
        ],
      }),
    ).toEqual(["snapshot", "stored-customer", "c-1", 3, "s", "c-1", "f", "c-2", ""]);
  });

  it("is a row's field, for the person the row names if any", () => {
    const row = { readModel: "customers", key: "c-1", person: "c-1" };
    expect(rowPlaces(row)("email")).toEqual({
      place: ["readModel", "customers", "c-1", "email"],
      named: ["c-1"],
    });
    expect(rowPlaces({ ...row, person: null })("email").named).toEqual([]);
  });
});
