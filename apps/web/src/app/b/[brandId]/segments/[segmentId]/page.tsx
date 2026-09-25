'use client';
import { useParams } from 'next/navigation';
import { SegmentEditor } from '@/components/segment-pages/SegmentEditor';
export default function EditSegmentPage() {
  const { segmentId } = useParams<{ segmentId: string }>();
  return <SegmentEditor segmentId={segmentId} />;
}
