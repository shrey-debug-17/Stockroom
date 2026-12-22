import { ArrowLeft } from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import type { Procedures } from "../api-contract";
import { trpc } from "../api";
import { LoadError, Loading, when } from "../components/ui";

type Entry = Procedures["team.activity"]["output"]["entries"][number];

const EVENT = {
  signed_in: { label: "Signed in", tone: "tag-good" },
  joined: { label: "Created account", tone: "tag-good" },
  signed_out: { label: "Signed out", tone: "" },
  wrong_password: { label: "Wrong password", tone: "tag-check" },
  blocked: { label: "Blocked, refused", tone: "tag-bad" },
  password_changed: { label: "Changed password", tone: "tag-wait" },
  password_reset: { label: "Password reset with a code", tone: "tag-wait" },
} as const;

/** For the owner: every change made in Stockroom, and every sign-in, by person and day. */
export function ActivityPage() {
  const account = trpc.auth.account.useQuery();
  const [tab, setTab] = useState<"activity" | "signins">("activity");
  const [userId, setUserId] = useState("");
  const [day, setDay] = useState("");
  if (account.isPending) return <Loading what="team" />;
  if (account.isError) return <LoadError title="Activity" error={account.error} retry={() => void account.refetch()} />;
  if (account.data.role !== "owner") {
    return (
      <>
        <h1>Activity</h1>
        <p className="quiet">Only the team owner can see the activity log.</p>
      </>
    );
  }
  return (
    <>
      <p className="back">
        <Link href="/team">
          <ArrowLeft aria-hidden /> Team
        </Link>
      </p>
      <div className="page-head">
        <h1>{tab === "activity" ? "Activity" : "Sign-ins"}</h1>
      </div>
      <nav className="tabs" aria-label="Logs">
        <button type="button" aria-current={tab === "activity" ? "page" : undefined} onClick={() => setTab("activity")}>
          Activity
        </button>
        <button type="button" aria-current={tab === "signins" ? "page" : undefined} onClick={() => setTab("signins")}>
          Sign-ins
        </button>
      </nav>
      <div className="log-filters">
        <label>
          <span>Person</span>
          <select value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Everyone</option>
            {account.data.members.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Day</span>
          <input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
        </label>
        {(userId || day) && (
          <button type="button" className="link" onClick={() => (setUserId(""), setDay(""))}>
            Show all
          </button>
        )}
      </div>
      {tab === "activity" ? <ActivityList key={`${userId}|${day}`} userId={userId || null} day={day || null} /> : <SignIns userId={userId || null} day={day || null} />}
      <p className="quiet">Activity is kept for 400 days and sign-ins for 180 days.</p>
    </>
  );
}

function ActivityList({ userId, day }: { userId: string | null; day: string | null }) {
  const [pages, setPages] = useState<(string | null)[]>([null]);
  return (
    <ul className="rows log">
      {pages.map((before, i) => (
        <ActivityPageRows key={before ?? "first"} userId={userId} day={day} before={before} last={i === pages.length - 1} more={(next) => setPages([...pages, next])} />
      ))}
    </ul>
  );
}

function ActivityPageRows({ userId, day, before, last, more }: { userId: string | null; day: string | null; before: string | null; last: boolean; more: (next: string) => void }) {
  const page = trpc.team.activity.useQuery({ userId, day, before });
  if (page.isPending) return <li className="row"><Loading what="activity" /></li>;
  if (page.isError) return <li className="row"><LoadError error={page.error} retry={() => void page.refetch()} /></li>;
  if (!before && page.data.entries.length === 0) return <li className="row quiet">Nothing here yet.</li>;
  return (
    <>
      {page.data.entries.map((e) => (
        <ActivityRow key={e.id} e={e} />
      ))}
      {last && page.data.more && (
        <li className="row">
          <button type="button" className="button" onClick={() => more(page.data.more!)}>
            Show older
          </button>
        </li>
      )}
    </>
  );
}

function ActivityRow({ e }: { e: Entry }) {
  return (
    <li className="row log-row">
      <span className="row-main">
        <span>{e.link ? <Link href={e.link}>{e.text}</Link> : e.text}</span>
        <span className="quiet">
          {e.name} · {when(e.at)}
        </span>
      </span>
    </li>
  );
}

function SignIns({ userId, day }: { userId: string | null; day: string | null }) {
  const list = trpc.team.signins.useQuery({ userId, day });
  if (list.isPending) return <Loading what="sign-ins" />;
  if (list.isError) return <LoadError error={list.error} retry={() => void list.refetch()} />;
  if (list.data.entries.length === 0) return <p className="quiet">Nothing here yet.</p>;
  return (
    <ul className="rows log">
      {list.data.entries.map((e) => (
        <li key={e.id} className="row log-row">
          <span className="row-main">
            <strong>{e.name}</strong>
            <span className="quiet">
              {when(e.at)} · {e.device} · {e.ip}
            </span>
          </span>
          <span className={`tag ${EVENT[e.event].tone}`}>{EVENT[e.event].label}</span>
        </li>
      ))}
    </ul>
  );
}
