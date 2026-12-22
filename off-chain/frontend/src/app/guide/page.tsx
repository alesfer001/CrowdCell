import type { Metadata } from "next";
import Link from "next/link";
import {
  FAUCET_URL,
  GRACE_DAYS,
  MIN_DEADLINE_HOURS,
  MIN_PLEDGE_CKB,
  PLEDGE_CELL_OVERHEAD,
  RECEIPT_CELL_CAPACITY,
  REPO_URL,
} from "@/lib/constants";
import { campaignDataSize, campaignCellCapacity } from "@/lib/serialization";
import { shannonsToCKB } from "@/lib/utils";

const TITLE = "Creator guide · CrowdCell";
const DESCRIPTION = "How to run an all-or-nothing campaign on CrowdCell: what it costs, what to write, and what happens at the deadline.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  openGraph: { title: TITLE, description: DESCRIPTION, type: "article", siteName: "CrowdCell" },
};

/** Deposit for a campaign with this much text, rounded to the nearest 10 CKB */
function exampleDeposit(titleLength: number, descriptionLength: number): string {
  const size = campaignDataSize("x".repeat(titleLength), "x".repeat(descriptionLength), 1);
  const ckb = Number(campaignCellCapacity(size)) / 1e8;
  return (Math.round(ckb / 10) * 10).toLocaleString("en-US");
}

const LINK = "text-cell hover:underline";

interface StepProps {
  id: string;
  title: string;
  children: React.ReactNode;
}

function Step({ id, title, children }: StepProps) {
  return (
    <section id={id} className="scroll-mt-28 border-t border-line pt-8 mt-8">
      <h2 className="font-display font-medium tracking-tight text-xl leading-snug">{title}</h2>
      <div className="mt-3 space-y-3 text-ink-2 [&_strong]:text-ink [&_strong]:font-semibold [&_ul]:list-disc [&_ul]:pl-5 [&_ul]:space-y-1.5">
        {children}
      </div>
    </section>
  );
}

const STEPS = [
  { id: "prepare", title: "1. Get a wallet and test CKB" },
  { id: "write", title: "2. Write the campaign" },
  { id: "goal", title: "3. Set the goal and deadline" },
  { id: "share", title: "4. Publish and share" },
  { id: "deadline", title: "5. After the deadline" },
  { id: "deposit", title: "6. Get your deposit back" },
];

/** How to run a campaign, from the first test CKB to closing the campaign cell */
export default function GuidePage() {
  const [prepare, write, goal, share, deadline, deposit] = STEPS;
  return (
    <article className="max-w-2xl mx-auto px-4 py-10 md:py-12">
      <p className="eyebrow">Creator guide</p>
      <h1 className="font-display font-medium tracking-tight text-[clamp(24px,3.2vw,36px)] leading-[1.15] mt-2.5 text-balance">
        Run your first campaign
      </h1>
      <p className="text-ink-2 mt-4">
        You set a goal and a deadline. If pledges reach the goal by the deadline, the CKB goes to you. If they
        don&apos;t, every backer gets their pledge back. CrowdCell runs on the CKB testnet for now, so this is a
        rehearsal with test CKB, not real money.
      </p>

      <nav aria-label="Steps" className="mt-6 rounded-[14px] border border-line bg-surface-2 p-4">
        <ol className="grid sm:grid-cols-2 gap-x-6 text-sm">
          {STEPS.map((step) => (
            <li key={step.id}>
              <a href={`#${step.id}`} className="inline-block py-1.5 text-ink-2 hover:text-ink">
                {step.title}
              </a>
            </li>
          ))}
        </ol>
      </nav>

      <Step {...prepare}>
        <p>
          Connect JoyID, or any other wallet in the connect window, then get free test CKB from the{" "}
          <a href={FAUCET_URL} target="_blank" rel="noopener noreferrer" className={LINK}>
            Nervos faucet
          </a>
          .
        </p>
        <p>
          Publishing sets aside a <strong>deposit</strong>, because on CKB you pay for the space your campaign takes
          on-chain. Longer text costs more: about {exampleDeposit(30, 200)} CKB for a 200-character description, and
          about {exampleDeposit(30, 1000)} CKB for 1,000 characters. Chinese characters and emoji take three to four
          times the space of a Latin letter. The create form shows the amount as you type. You get the deposit back at
          the end (step 6), and CrowdCell charges no fee.
        </p>
      </Step>

      <Step {...write}>
        <p>
          The title and description are stored on-chain and <strong>can&apos;t be edited after you publish</strong>.
          Write them somewhere else first and have someone read them.
        </p>
        <ul>
          <li>Open with one sentence saying what you&apos;ll make and who it&apos;s for. It shows in link previews.</li>
          <li>Say what the money pays for, and when backers will see the result.</li>
          <li>Say who you are, and link to earlier work.</li>
          <li>Keep long plans, images and budgets on a page of your own and paste its address. Line breaks are kept.</li>
        </ul>
        <p>
          If you have a Vellum identity, attach it on the form. Backers can then open your profile from the campaign
          page.
        </p>
      </Step>

      <Step {...goal}>
        <ul>
          <li>
            <strong>Goal:</strong> the least you need to deliver. One CKB short means you receive nothing, and pledges
            can keep coming in past the goal until the deadline.
          </li>
          <li>
            <strong>Deadline:</strong> long enough to reach people, short enough that they don&apos;t put it off. Two
            to four weeks is a good start; the minimum is {MIN_DEADLINE_HOURS} hour. It is stored as a block number, so
            the real end can land a little before or after the time you picked.
          </li>
        </ul>
        <p>
          Neither can be changed later, by you or by us. You also can&apos;t cancel a campaign or end it early.
        </p>
      </Step>

      <Step {...share}>
        <p>
          Sign once in your wallet. The campaign page opens when the transaction is on-chain, usually within a minute.
          Share that page&apos;s address: chats and social posts show a card with your title and progress.
        </p>
        <p>
          Tell backers what they need: a CKB wallet, and at least {MIN_PLEDGE_CKB} CKB to pledge plus about{" "}
          {shannonsToCKB(PLEDGE_CELL_OVERHEAD + RECEIPT_CELL_CAPACITY)} CKB in deposits, which they get back. The
          pledge form shows the full breakdown before they sign.
        </p>
        <p>
          Post updates from the campaign page while it runs and after it ends. Each one is stored on-chain, so it locks
          a deposit too: roughly 100 CKB, plus 1 CKB per character. You get it back if you delete the update.
        </p>
        <p>
          Follow progress under{" "}
          <Link href="/dashboard/campaigns" className={LINK}>
            My campaigns
          </Link>
          .
        </p>
      </Step>

      <Step {...deadline}>
        <p>
          A bot settles the campaign, and you don&apos;t have to do anything. It sleeps when nobody is using the site;
          opening your campaign page wakes it, and settling then takes a few minutes.
        </p>
        <ul>
          <li>
            <strong>Funded:</strong> each pledge is paid to the wallet that created the campaign.
          </li>
          <li>
            <strong>Unsuccessful:</strong> each pledge goes back to its backer.
          </li>
        </ul>
        <p>
          If the bot is down, you, a backer or anyone else can do the same from the campaign page. The rules are in the
          on-chain scripts, so whoever does it can&apos;t send the money anywhere else.
        </p>
      </Step>

      <Step {...deposit}>
        <p>
          Your campaign stays on-chain for about {GRACE_DAYS} days after the deadline, so that every backer has time to
          settle and take back their own deposit. After that, once every pledge is settled, My campaigns shows a button
          that closes the campaign and returns your deposit.
        </p>
      </Step>

      <div className="mt-10 rounded-[14px] border border-line bg-surface-2 p-5">
        <p className="font-semibold">Ready?</p>
        <p className="text-sm text-ink-2 mt-1">
          Questions, or something that didn&apos;t work?{" "}
          <a href={`${REPO_URL}/issues`} target="_blank" rel="noopener noreferrer" className={LINK}>
            Open an issue on GitHub
          </a>
          .
        </p>
        <Link
          href="/campaigns/new"
          className="mt-4 inline-flex items-center px-4 py-2.5 rounded-lg font-semibold text-sm bg-fund text-fund-ink hover:brightness-105 min-h-[44px]"
        >
          Create a campaign
        </Link>
      </div>
    </article>
  );
}
