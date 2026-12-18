export const boardStyles = `
:root {
  color-scheme: light dark;
  font:
    14px/1.6 -apple-system,
    BlinkMacSystemFont,
    "PingFang SC",
    sans-serif;
  --bg: light-dark(#f6f8fa, #16191e);
  --fg: light-dark(#202b39, #e8edf5);
  --surface: light-dark(#fff, #20252d);
  --line: light-dark(#dce3eb, #394350);
  --quiet: light-dark(#52667b, #a0b0c4);
  --green: light-dark(#077761, #76dbb6);
  --blue: light-dark(#185fbd, #85baff);
  --purple: light-dark(#7447ae, #bf9bf5);
}
* {
  box-sizing: border-box;
}
.safe {
  color: var(--green);
}
.mock {
  color: var(--purple);
}
.badge {
  font-size: 11px;
  border: 1px solid currentColor;
  border-radius: 5px;
  padding: 1px 5px;
}
body {
  margin: 0;
  background: var(--bg);
  color: var(--fg);
}
main {
  overflow-wrap: anywhere;
  max-width: 900px;
  margin: auto;
  padding: 18px 18px;
}
header {
  display: flex;
  align-items: center;
  gap: 9px;
  font-weight: 650;
  font-size: 16px;
}
header svg {
  width: 27px;
  height: 27px;
}
h1 {
  font-size: 25px;
  letter-spacing: -0.04em;
  line-height: 1.2;
  margin: 14px 0 4px;
}
h2 {
  font-size: 15px;
  margin: 0;
}
small,
.quiet {
  color: var(--quiet);
  font-size: 12px;
}
.status {
  display: flex;
  gap: 12px;
  flex-wrap: wrap;
}
.summary {
  margin: 12px 0;
  display: flex;
  gap: 5px 8px;
  flex-wrap: wrap;
  font-size: 12px;
}
.summary span {
  background: var(--surface);
  padding: 3px 7px;
  border-radius: 6px;
  border: 1px solid var(--line);
}
.lead {
  padding: 14px 16px;
  border: 1px solid var(--line);
  border-radius: 13px;
  background: var(--surface);
  margin-bottom: 16px;
}
.lead strong {
  color: var(--green);
}
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 274px), 1fr));
  gap: 13px;
}
.task {
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 13px;
  padding: 16px;
}
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.phase {
  font-size: 12px;
  margin-left: auto;
  border-radius: 6px;
  padding: 2px 7px;
  background: var(--bg);
}
.title {
  font-size: 15px;
  font-weight: 550;
  margin: 8px 0 2px;
  overflow-wrap: anywhere;
}
.engine {
  color: var(--blue);
}
.task[data-engine="antigravity"] .engine {
  color: var(--purple);
}
dl {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 5px 13px;
  font-size: 13px;
  margin: 10px 0;
}
dt {
  color: var(--quiet);
}
dd {
  margin: 0;
  overflow-wrap: anywhere;
}
details {
  margin-top: 13px;
  border-top: 1px solid var(--line);
  padding-top: 10px;
}
summary {
  cursor: pointer;
  color: var(--quiet);
  font-size: 13px;
}
ul {
  padding-left: 20px;
}
section.log {
  margin-top: 24px;
}
ol {
  list-style: none;
  padding: 0;
  margin: 9px 0;
}
ol li {
  display: grid;
  grid-template-columns: 72px 1fr;
  gap: 12px;
  padding: 9px 0;
  border-bottom: 1px solid var(--line);
  font-size: 13px;
}
time {
  font-variant-numeric: tabular-nums;
  color: var(--quiet);
}
footer {
  margin-top: 23px;
  font-size: 12px;
  color: var(--quiet);
}
.error {
  color: light-dark(#a7540a, #ffbf79);
}
button {
  font: inherit;
  background: var(--surface);
  color: var(--fg);
  border: 1px solid var(--line);
  border-radius: 7px;
  padding: 5px 12px;
  cursor: pointer;
}
#empty {
  padding: 25px 0;
}
#connection {
  margin-left: auto;
  font-size: 12px;
  font-weight: 400;
}
@media (max-width: 400px) {
  main {
    padding: 18px 12px;
  }
  h1 {
    font-size: 23px;
  }
  .task {
    padding: 13px;
  }
}
.grid {
  position: relative;
  margin-left: 15px;
  padding-left: 20px;
  border-left: 1px solid var(--line);
}
.task {
  position: relative;
  min-width: 0;
}
.task:before {
  content: "";
  position: absolute;
  width: 20px;
  left: -21px;
  top: 25px;
  border-top: 1px solid var(--line);
}
.phase {
  border: 1px solid currentColor;
}
.task[data-state="waiting"] .phase {
  color: var(--quiet);
}
.task[data-state="working"] .phase {
  color: var(--blue);
  background: color-mix(in srgb, var(--blue) 9%, var(--surface));
}
.task[data-state="attention"] .phase {
  color: light-dark(#9b5000, #ffbf79);
  background: light-dark(#fff5e7, #3b2b1c);
}
.task[data-state="reviewing"] .phase {
  color: var(--purple);
  background: color-mix(in srgb, var(--purple) 9%, var(--surface));
}
.task[data-state="finished"] .phase {
  color: var(--green);
  background: color-mix(in srgb, var(--green) 9%, var(--surface));
}
.stage {
  display: block;
  font-size: 12px;
  color: var(--quiet);
  margin: 4px 0;
}
.next-step {
  padding: 9px 11px;
  border-radius: 7px;
  background: var(--bg);
  font-size: 12px;
  color: var(--quiet);
}
.lead {
  border-left: 3px solid var(--green);
}
@media (max-width: 400px) {
  .grid {
    margin-left: 10px;
    padding-left: 12px;
  }
  .task:before {
    width: 12px;
    left: -13px;
  }
  .status {
    gap: 6px;
  }
  .summary {
    gap: 6px;
  }
  .summary span {
    padding: 3px 6px;
  }
  header {
    flex-wrap: wrap;
  }
  .title {
    font-size: 15px;
  }
}
.health {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 135px), 1fr));
  gap: 8px;
  margin: 14px 0;
}
.health div {
  padding: 10px 12px;
  background: var(--surface);
  border: 1px solid var(--line);
  border-radius: 10px;
}
.health b {
  display: block;
  font-size: 12px;
  color: var(--quiet);
  font-weight: 400;
}
.health strong {
  font-size: 14px;
}
.lead {
  box-shadow: 0 4px 20px #00000005;
}
.task {
  box-shadow: 0 4px 20px #00000005;
}
.task[data-state="working"] {
  border-top: 2px solid var(--blue);
}
.task[data-state="finished"] {
  border-top: 2px solid var(--green);
}
.task[data-state="attention"] {
  border-top: 2px solid #b87930;
}
.tools {
  margin-top: 16px;
}
.tools button {
  width: 100%;
  text-align: left;
}
.log details {
  margin: 0;
  border: 0;
  padding: 0;
}
.log summary {
  color: var(--fg);
}
.log small {
  display: block;
  padding-top: 6px;
}
#copy-status {
  display: block;
  min-height: 18px;
}
@media (prefers-reduced-motion: no-preference) {
  .task {
    transition: border-color 0.2s;
  }
}
.diagnostics {
  padding: 10px 14px;
  border: 1px solid var(--line);
  border-radius: 10px;
  background: var(--surface);
}
.diagnostics summary {
  font-weight: 550;
  color: var(--fg);
}
.diagnostics .health div {
  padding: 5px 0;
  border: 0;
}
.lead small {
  display: block;
  margin-top: 6px;
  font-variant-numeric: tabular-nums;
}
.task .facts {
  display: flex;
  gap: 4px 12px;
  flex-wrap: wrap;
  align-items: center;
  font-variant-numeric: tabular-nums;
  font-size: 12px;
  margin: 7px 0;
  color: var(--quiet);
}
.task .facts:empty {
  display: none;
}
.task details {
  margin-top: 9px;
  padding-top: 8px;
}
@media (min-width: 640px) {
  .grid {
    margin: 0;
    padding: 0;
    border: 0;
  }
  .task:before {
    display: none;
  }
}
`;
