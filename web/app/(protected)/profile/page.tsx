import { Suspense } from "react";
import Link from "next/link";
import { gatePage } from "@/components/AuthGate";
import { TopBar } from "@/components/TopBar";
import { DisplayNameForm } from "@/components/profile/DisplayNameForm";
import { ChangePasswordForm } from "@/components/profile/ChangePasswordForm";
import { SignOutEverywhereForm } from "@/components/profile/SignOutEverywhereForm";
import { loadAccountView, requireMember } from "@/lib/auth";
import { signOut } from "@/lib/authActions";
import { formatLastSignIn } from "../../../../src/http/dashboardProfile";

// ADR-0011 PR 5 — the signed-in member's own profile. Read per request (the
// session, the name and the last sign-in are all per user): never pre-rendered.
export const dynamic = "force-dynamic";

export const metadata = { title: "Profile — Ops Hub" };

export default async function ProfilePage() {
  // ADR-0011 §1: page-level membership gate.
  const blocked = await gatePage();
  if (blocked) return blocked;

  const gate = await requireMember();

  return (
    <main className="mx-auto flex max-w-[760px] flex-col gap-[26px] px-4 pt-6 sm:px-8 sm:pt-8 pb-[72px]">
      <Suspense fallback={<div className="h-14 animate-pulse rounded-xl bg-surface" />}>
        <TopBar />
      </Suspense>

      <div className="flex items-baseline justify-between gap-4">
        <h2 className="text-heading font-[650]">Your profile</h2>
        <Link href="/" className="text-meta text-text-muted underline hover:text-text">
          Back to the dashboard
        </Link>
      </div>

      {gate.kind === "member" ? <ProfileBody userId={gate.userId} /> : <NoSignIn />}
    </main>
  );
}

// Under DASHBOARD_AUTH=off nobody is signed in, so there is no profile to show.
function NoSignIn() {
  return (
    <p className="rounded-xl border border-border bg-surface p-5 text-meta text-text-muted shadow-card">
      Profiles are available when dashboard sign-in is switched on. Right now this dashboard is
      protected by the shared access prompt only, so there is no personal account to show.
    </p>
  );
}

async function ProfileBody({ userId }: { userId: string }) {
  let account: Awaited<ReturnType<typeof loadAccountView>>;
  try {
    account = await loadAccountView(userId);
  } catch {
    // Fixed text: never a raw error message on an auth page.
    return (
      <div
        role="alert"
        className="rounded-xl border border-critical/30 bg-critical/[0.12] p-5 text-body text-critical shadow-card"
      >
        Your profile could not be loaded right now. Reload the page in a few minutes.
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <Card title="Account" note="These two come from your sign-in and cannot be edited here.">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 px-[22px] py-[17px] text-meta">
          <dt className="text-text-muted">Email</dt>
          <dd className="font-mono break-all">{account.email ?? "Not available"}</dd>
          <dt className="text-text-muted">Last sign-in</dt>
          <dd className="font-mono">{formatLastSignIn(account.lastSignInAt)}</dd>
        </dl>
      </Card>

      <Card title="Display name" note="Shown in the audit trail next to your changes. Up to 80 characters.">
        <DisplayNameForm initialName={account.displayName} />
      </Card>

      <Card
        title="Change password"
        note="You will stay signed in here. Your other devices are signed out."
      >
        <ChangePasswordForm />
      </Card>

      <Card title="Sign out" note="End this session, or every session you have on every device.">
        <div className="flex flex-col gap-4 px-[22px] py-[17px]">
          <form action={signOut}>
            <button
              type="submit"
              className="rounded-lg border border-border bg-surface-raised px-3 py-1.5 text-meta font-[600] text-text hover:opacity-90 focus-visible:ring-2 focus-visible:ring-accent focus-visible:outline-none"
            >
              Sign out of this device
            </button>
          </form>
          <SignOutEverywhereForm />
        </div>
      </Card>
    </div>
  );
}

function Card({
  title,
  note,
  children,
}: {
  title: string;
  note: string;
  children: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-border bg-surface shadow-card">
      <div className="border-b border-border-soft px-[22px] py-[17px]">
        <h3 className="text-body font-[650]">{title}</h3>
        <p className="mt-1 text-meta text-text-muted">{note}</p>
      </div>
      {children}
    </section>
  );
}
