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
