import { queryClient, trpc } from "../api";
import { ConfirmButton, Loading, LoadError } from "../components/ui";

export function AccountPage() {
  const account = trpc.auth.account.useQuery();
  const logout = trpc.auth.logout.useMutation({
    onSuccess: () => {
      // A full reload, so nothing from this account stays in memory on a shared device.
      queryClient.clear();
      window.location.assign("/");
    },
  });
  const replace = trpc.auth.replaceInviteCode.useMutation({ onSuccess: () => account.refetch() });

  if (account.isPending) return <Loading what="team" />;
  if (account.isError) return <LoadError error={account.error} retry={() => void account.refetch()} />;
  const { name, email, teamName, inviteCode, members } = account.data;
  return (
    <>
      <div className="page-head">
        <h1>{teamName}</h1>
      </div>
      <p className="lead">Everyone here sees the same invoices and deliveries.</p>
      <ul className="people">
        {members.map((m) => (
          <li key={m.id}>
            {m.name}
            {m.role === "owner" && <span className="tag">Owner</span>}
          </li>
        ))}
      </ul>
      {inviteCode && (
        <section className="block">
          <h2>Invite a teammate</h2>
          <p>Ask them to create an account with this code. Anyone who has it can join, so share it only with your team.</p>
          <p className="invite code">{inviteCode}</p>
          <ConfirmButton label="Replace this code" question="Make a new code? The current one stops working." confirmLabel="Replace code" onConfirm={() => replace.mutate()} />
        </section>
      )}
      <section className="block">
        <h2>Your account</h2>
        <p>
          {name}, {email}
        </p>
        <button type="button" className="button" onClick={() => logout.mutate()} disabled={logout.isPending}>
          Sign out
        </button>
      </section>
    </>
  );
}
