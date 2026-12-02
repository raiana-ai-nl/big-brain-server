import { Type } from 'typebox';

/** An event people attend with the app. `current` marks the one that is on now: new matches belong to it. */
export const Event = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    city: Type.String(),
    venue: Type.String(),
    /** ISO time with offset. */
    startsAt: Type.String(),
    /** Which picture the app shows on the event's card, e.g. "stage" or "hall". */
    cover: Type.String(),
    /** How many people the organisers expect. */
    people: Type.Integer({ minimum: 0 }),
    current: Type.Boolean(),
  },
  { $id: 'Event' },
);

export const EventList = Type.Object({ events: Type.Array(Type.Ref('Event')) });
