import { CopyButton } from "./copy-button"
interface CodeBlockProps{
  code:string
}
export function CodeBlock({code}:CodeBlockProps) {
  return (
    <div className="relative rounded-md overflow-auto max-w-full">
      <pre className="pr-8 bg-muted p-4 rounded-md">
        {code}
      </pre>
      <CopyButton text={code} />
    </div>
  )
}
