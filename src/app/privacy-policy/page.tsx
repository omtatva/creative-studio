import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Privacy Policy | Feedo by Omtatva Digitals",
  description: "What Feedo collects, how it is used, and how Google account data is handled.",
};

const CONTACT = "itsupport@omtatvadigitals.com";
const UPDATED = "18 December 2026";

/** Public page (no sign-in): linked from the home page and given to Google for the OAuth consent screen. Keep it true to what the code does. */
export default function PrivacyPolicyPage() {
  return (
    <main className="mx-auto max-w-3xl px-6 py-12 text-sm leading-relaxed text-foreground">
      <Link href="/" className="text-xs font-medium text-primary hover:underline">← Home</Link>
      <h1 className="mt-4 text-2xl font-bold">Privacy Policy</h1>
      <p className="mt-1 text-xs text-foreground-muted">Last updated: {UPDATED}</p>
      <p className="mt-4">
        Feedo (Creative Studio) is a creative project management and video production tool run by Omtatva Digitals (&ldquo;we&rdquo;). This policy explains what
        information Feedo collects, what it is used for, who it is shared with, and the choices you have.
      </p>

      <Section title="1. Information we collect">
        <List items={[
          <><b>Account:</b> your name, email address and profile photo if you add one. Passwords are handled by Google Firebase Authentication; we cannot read them.</>,
          <><b>Workspace content:</b> what you and your team put into Feedo, such as projects, tasks, files and videos, comments, reviews and settings.</>,
          <><b>Reviewers you invite by link:</b> the email address the link was sent to, and the name, comments and decisions the reviewer enters.</>,
          <><b>Enquiries:</b> the details you type into a contact or sales form.</>,
          <><b>Technical records:</b> server logs, IP address (used to prevent abuse), and activity such as who downloaded a file and when.</>,
          <><b>Plan records:</b> your plan and payment status. Feedo does not collect card details.</>,
        ]} />
      </Section>

      <Section title="2. How we use it">
        <p>Only to run Feedo: to sign you in, show your work to the people in your workspace, send the invitations and notices the app&apos;s features create, process your videos, enforce plan limits, keep the service secure, and give support. We do not sell your information and we do not use it for advertising.</p>
      </Section>

      <Section title="3. Google account data">
        <p>Connecting a Google account is optional. Each connection belongs to the one person who made it.</p>
        <p className="mt-3"><b>Gmail (send only).</b> Used to send emails from your address when a Feedo feature sends one, such as a team invitation or a review request. Feedo cannot read, change or delete your email.</p>
        <p className="mt-3"><b>Google Drive (read only).</b> Used by the subtitle and video jobs that you start. Feedo reads the files those jobs need: the script sheet, the script documents listed in it, and the videos in the folders you give. It reads them with your access so you do not have to share each one. Feedo cannot change or delete anything with this permission. Finished files are written by Feedo&apos;s own service account into the folder you choose.</p>
        <p className="mt-3"><b>What is kept.</b> Your Google email address and an access key (refresh token), stored encrypted; file and folder IDs and names; job results, including small preview images of video frames. Copies of videos and scripts made for processing are temporary and are removed when that episode&apos;s processing ends.</p>
        <p className="mt-3"><b>Limited use.</b> Feedo&apos;s use and transfer of information received from Google APIs to any other app adheres to the{" "}
          <a className="text-primary underline" href="https://developers.google.com/terms/api-services-user-data-policy" target="_blank" rel="noreferrer">Google API Services User Data Policy</a>,
          including the Limited Use requirements. Google user data is used only to provide the features described here. It is not sold, not used for advertising, and not used to train AI or machine learning models. People at Omtatva Digitals do not read it unless you ask us to for support, it is needed for security, or the law requires it.</p>
      </Section>

      <Section title="4. AI features">
        <p>Subtitles and video upscaling run on our own cloud workers. Text you type into AI Studio is sent to the AI provider selected there (Google Gemini, NVIDIA, or a locally run model) to produce the answer. Files from your Google Drive are not sent to AI Studio providers.</p>
      </Section>

      <Section title="5. Who it is shared with">
        <List items={[
          <>People in your workspace, according to their role, and people you send a review link to.</>,
          <>Companies that host or run parts of Feedo for us: Google (Google Cloud and Firebase) and, only when you use AI Studio, the selected AI provider.</>,
          <>Authorities, when the law requires it.</>,
        ]} />
      </Section>

      <Section title="6. Storage and security">
        <p>Data is stored on Google Cloud. Video processing runs in India and Singapore; other data may be stored in other Google Cloud regions. Connections use HTTPS, access is limited by sign-in and role, and Google access keys and saved API keys are encrypted.</p>
        <p className="mt-3">Feedo uses your browser&apos;s storage to keep you signed in, and a short-lived cookie while you connect Google Drive. It does not use advertising trackers.</p>
      </Section>

      <Section title="7. Keeping and deleting data">
        <List items={[
          <>Information is kept while your account or workspace is active.</>,
          <><b>Disconnect Google:</b> Disconnect in Feedo deletes the stored access key at once. You can also remove access at{" "}
            <a className="text-primary underline" href="https://myaccount.google.com/permissions" target="_blank" rel="noreferrer">myaccount.google.com/permissions</a>.</>,
          <><b>Delete your data:</b> write to <a className="text-primary underline" href={`mailto:${CONTACT}`}>{CONTACT}</a> to have your account, workspace data or Google-related data deleted, or to get a copy of your information or correct it.</>,
        ]} />
      </Section>

      <Section title="8. Other">
        <p>Feedo is a work tool and is not intended for children. If this policy changes, the new version will be posted on this page with a new date.</p>
      </Section>

      <Section title="9. Contact">
        <p>Omtatva Digitals · <a className="text-primary underline" href={`mailto:${CONTACT}`}>{CONTACT}</a></p>
      </Section>
    </main>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="mb-2 text-base font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function List({ items }: { items: React.ReactNode[] }) {
  return <ul className="list-disc space-y-1.5 pl-5">{items.map((item, i) => <li key={i}>{item}</li>)}</ul>;
}
