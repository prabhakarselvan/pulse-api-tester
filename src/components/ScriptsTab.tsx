import { useRef, useState } from "react";
import type { EditorView } from "@codemirror/view";
import { useStore } from "../store";
import { CodeEditor } from "./CodeEditor";
import { Panel, Segmented, type SegOption } from "./ui";
import { insertSnippet, SnippetMenu } from "./Snippets";
import { useVarIndex } from "./useVarIndex";

type Which = "pre" | "post";

export function ScriptsTab() {
  const [which, setWhich] = useState<Which>("pre");
  const request = useStore((s) => s.request);
  const patch = useStore((s) => s.patch);
  const varIndex = useVarIndex();
  const viewRef = useRef<EditorView | null>(null);

  const value = which === "pre" ? request.preRequestScript : request.postResponseScript;
  const setValue = (v: string) =>
    patch(which === "pre" ? { preRequestScript: v } : { postResponseScript: v });

  const opts: SegOption<Which>[] = [
    { value: "pre", label: "Pre-request", badge: request.preRequestScript.trim() ? "•" : undefined },
    { value: "post", label: "Post-response", badge: request.postResponseScript.trim() ? "•" : undefined },
  ];

  return (
    <div className="flex h-full flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segmented options={opts} value={which} onChange={setWhich} />
        <SnippetMenu
          phase={which}
          onPick={(code) => insertSnippet(viewRef.current, code, (c) => setValue((value ? value + "\n\n" : "") + c))}
        />
      </div>
      <div className="min-h-0 flex-1">
        <Panel className="h-full overflow-hidden">
          <CodeEditor
            key={which}
            value={value}
            onChange={setValue}
            lang="javascript"
            scriptApi
            searchable
            variables={varIndex}
            onView={(v) => (viewRef.current = v)}
            placeholder={
              which === "pre"
                ? "// Runs before the request is sent. Type pm. for suggestions.\n// pm.environment.set('token', '...');\n// pm.request.headers.upsert({ key: 'X-Key', value: 'value' });"
                : "// Runs after the response arrives. Type pm. for suggestions.\n// pm.test('Status is 200', function () {\n//   pm.response.to.have.status(200);\n// });\n// pm.environment.set('id', pm.response.json().id);"
            }
          />
        </Panel>
      </div>
      <p className="text-[11px] leading-relaxed text-slate-400 dark:text-slate-500">
        Postman-compatible: <Code>pm</Code>, <Code>console</Code>, <Code>xml2Json</Code>, <Code>_</Code> (lodash),{" "}
        <Code>CryptoJS</Code>, <Code>Buffer</Code>, and <Code>require()</Code> for moment, uuid, ajv, chai, xml2js and
        csv-parse. Collection and folder scripts run first. Results show in the response <b>Tests</b> tab and the
        Console.
      </p>
    </div>
  );
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-slate-100 px-1 dark:bg-white/[0.06]">{children}</code>;
}
