'use client';
import { useParams } from 'next/navigation';
import { TemplateEditor } from '@/components/templates/TemplateEditor';
export default function EditTemplatePage() {
  const { templateId } = useParams<{ templateId: string }>();
  return <TemplateEditor templateId={templateId} />;
}
