import { COLOR } from '@/theme/tokens';
import { useFileBlobUrl } from '@/shared/hooks/useFileBlobUrl';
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
  const blobUrl = useFileBlobUrl(url);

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
