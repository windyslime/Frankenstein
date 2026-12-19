import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function MarkdownContent({ content, className = '' }: { content?: string; className?: string }) {
  return (
    <div className={`markdown-content ${className}`}>
      <Markdown
        remarkPlugins={[remarkGfm]}
        skipHtml
        components={{
          a: ({ children, href }) => (
            href ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a> : <span>{children}</span>
          ),
          table: ({ children }) => <div className="markdown-table-scroll"><table>{children}</table></div>,
        }}
      >
        {content ?? ''}
      </Markdown>
    </div>
  );
}
