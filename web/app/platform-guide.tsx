import Link from "next/link";
import { platformGuidance } from "../lib/platform-guidance";

const statusLabel = {
  "initial-target": "INITIAL TARGET",
  "evidence-gated": "EVIDENCE GATED",
  unavailable: "UNAVAILABLE",
} as const;

export function PlatformGuide() {
  return (
    <section
      className="platform-section page-section"
      id="platforms"
      aria-labelledby="platform-heading"
    >
      <div className="platform-heading">
        <p className="eyebrow">Choose with the platform boundary visible</p>
        <h2 id="platform-heading">
          Runs on Node.js 24+.
          <br />
          <em>Honest about native store status.</em>
        </h2>
        <p>
          The Zyrk CLI is pure JavaScript and runs anywhere Node.js 24 or newer
          is installed (with shell, PowerShell, and legacy npm{" "}
          <code>0.8.9</code> bootstrap options). Shared-store installation
          tracks native filesystem verification separately per OS.
        </p>
      </div>
      <div className="platform-grid">
        {platformGuidance.map((platform) => (
          <article
            className={`platform-card is-${platform.status}`}
            key={platform.id}
          >
            <div className="platform-card-header">
              <h3>{platform.name}</h3>
              <span>{statusLabel[platform.status]}</span>
            </div>
            <p>{platform.summary}</p>
            <dl>
              <div>
                <dt>CLI bootstrap</dt>
                <dd>
                  <code>{platform.bootstrapCommand}</code>
                </dd>
              </div>
              <div>
                <dt>Project install</dt>
                <dd>
                  {platform.projectCommand ? (
                    <code>{platform.projectCommand}</code>
                  ) : (
                    <span>Blocked on NTFS ACL isolation</span>
                  )}
                </dd>
              </div>
            </dl>
            <small>{platform.evidence}</small>
          </article>
        ))}
      </div>
      <Link className="text-link" href="/docs#compatibility">
        Read the compatibility evidence <span aria-hidden="true">↗</span>
      </Link>
    </section>
  );
}
