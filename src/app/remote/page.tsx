import type { Metadata } from 'next';
import { RemoteControl } from '@/components/remote-control';

export const metadata: Metadata = {
  title: '遥控 · LibreTV',
  description: '把片推到投影仪 / 电视上播放，手机当遥控器',
};

export default function RemotePage() {
  return <RemoteControl />;
}
