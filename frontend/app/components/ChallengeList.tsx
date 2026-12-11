import Link from 'next/link';

// Without a generated Database type, current supabase-js parses an embed as an
// array. PostgREST still returns one object for a many-to-one challenge row.
type EmbeddedTitle = { title: string } | { title: string }[] | null | undefined;

type Challenge = {
  challenge_id: string;
  challenges: EmbeddedTitle;
};

export function embeddedTitle(value: EmbeddedTitle): string {
  if (!value) return '';
  return Array.isArray(value) ? (value[0]?.title ?? '') : value.title;
}

export default function ChallengeList({ challenges }: { challenges: Challenge[] }) {
  return (
    <ul className="mt-4">
      {challenges.length === 0 ? (
        <li className="text-gray-500">No challenges found.</li>
      ) : (
        challenges.map((item) => (
          <li key={item.challenge_id} className="py-2">
            <Link
              href={`/dashboard/challenges/${item.challenge_id}`}
              className="text-indigo-600 hover:underline"
              aria-label={`View challenge: ${embeddedTitle(item.challenges)}`}
            >
              {embeddedTitle(item.challenges)}
            </Link>
          </li>
        ))
      )}
    </ul>
  );
}