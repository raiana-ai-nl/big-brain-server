import { Type, type Static } from 'typebox';
import { NodeId } from './sync.js';

/** The Meeting node's id in the graphs: "<personId>:meeting:<id>". */
export const MeetingId = NodeId;

export const RegisterMeetingBody = Type.Object({ meetingId: MeetingId }, { additionalProperties: false });
export type RegisterMeetingBody = Static<typeof RegisterMeetingBody>;

export const RegisteredMeeting = Type.Object({
  meetingId: Type.String(),
  createdAt: Type.String(),
  joinUrl: Type.String(),
});

export const MeetingParams = Type.Object({ id: MeetingId });

export const JoinMeetingBody = Type.Object(
  {
    /** The participant's name as their own profile has it, shown to the organiser. */
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  },
  { additionalProperties: false },
);
export type JoinMeetingBody = Static<typeof JoinMeetingBody>;

export const JoinedMeeting = Type.Object({ meetingId: Type.String(), joinedAt: Type.String() });

export const MeetingParticipants = Type.Object({
  participants: Type.Array(
    Type.Object({
      personId: Type.String(),
      name: Type.Union([Type.String(), Type.Null()]),
      joinedAt: Type.String(),
    }),
  ),
});

const Nullable = <T extends Parameters<typeof Type.Union>[0][number]>(t: T) => Type.Union([t, Type.Null()]);

export const SharedMeeting = Type.Object({
  meetingId: Type.String(),
  title: Nullable(Type.String()),
  startedAt: Nullable(Type.String()),
  endedAt: Nullable(Type.String()),
  durationMs: Nullable(Type.Number()),
  languages: Type.Array(Type.String()),
  organiser: Type.Object({ personId: Type.String(), name: Nullable(Type.String()) }),
  joinedAt: Nullable(Type.String()),
  topics: Type.Array(
    Type.Object({
      key: Type.String(),
      name: Type.String(),
      rank: Type.Number(),
      frequency: Type.Number(),
      depth: Type.Number(),
    }),
  ),
});

export const JoinedMeetings = Type.Object({
  meetings: Type.Array(Type.Object({ meetingId: Type.String(), joinedAt: Type.String() })),
});
