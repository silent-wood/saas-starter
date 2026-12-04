import { fileApi } from '@/shared/api/file';
import { COLOR } from '@/theme/tokens';
import { useQuery } from '@tanstack/react-query';
import { Avatar } from 'antd';

export function UserAvatar({
  url,
  name,
  size = 28,
}: {
  url?: string | null;
  name?: string;
  size?: number;
}) {
  const fileId = url?.match(/\/files\/([^/]+)\/download/)?.[1];
  const { data: blobUrl } = useQuery({
    queryKey: ['avatar-blob', fileId],
    enabled: Boolean(fileId),
    staleTime: 10 * 60 * 1000,
    queryFn: async () => {
      const blob = await fileApi.downloadBlob(fileId!);
      return URL.createObjectURL(blob);
    },
  });

  return (
    <Avatar
      src={blobUrl}
      size={size}
      style={{ backgroundColor: COLOR.primary, color: COLOR.surface, flexShrink: 0 }}
    >
      {name?.[0] ?? '?'}
    </Avatar>
  );
}
