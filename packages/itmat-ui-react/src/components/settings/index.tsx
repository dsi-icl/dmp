import { FunctionComponent } from 'react';
import { Button, Card, Space, Typography, Upload, message } from 'antd';
import { enumConfigType, ISystemConfig } from '@itmat-broker/itmat-types';
import { getBase64 } from '../../utils/tools';
import { trpc } from '../../utils/trpc';
import LoadSpinner from '../reusable/loadSpinner';

const configInput = { configType: enumConfigType.SYSTEMCONFIG, key: null, useDefault: true };

export const SettingsPage: FunctionComponent = () => {
    const utils = trpc.useUtils();
    const config = trpc.config.getConfig.useQuery(configInput);
    const setFavicon = trpc.config.setFavicon.useMutation({
        onSuccess: ({ logoLink }) => {
            utils.config.getConfig.setData(configInput, current => current
                ? { ...current, properties: { ...current.properties, logoLink } }
                : current);
            void message.success(logoLink ? 'Browser tab icon updated.' : 'Browser tab icon removed.');
        },
        onError: error => { void message.error(error.message); }
    });

    if (config.isLoading) return <LoadSpinner />;
    if (config.isError) return <p>Could not load system settings.</p>;
    const logoLink = (config.data.properties as ISystemConfig).logoLink?.trim();

    return <Card title='Settings'>
        <Typography.Title level={4}>Browser tab icon</Typography.Title>
        <Typography.Paragraph>PNG or JPEG, up to 64 KB.</Typography.Paragraph>
        <Space>
            {logoLink && <img src={logoLink} alt='Current browser tab icon' width={32} height={32} />}
            <Upload
                accept='image/png,image/jpeg'
                showUploadList={false}
                disabled={setFavicon.isLoading}
                beforeUpload={async (file) => {
                    if (!['image/png', 'image/jpeg'].includes(file.type) || file.size > 64 * 1024) {
                        void message.error('Choose a PNG or JPEG image no larger than 64 KB.');
                    } else {
                        try {
                            setFavicon.mutate({ logoLink: await getBase64(file) });
                        } catch {
                            void message.error('Could not read the image.');
                        }
                    }
                    return false;
                }}
            >
                <Button loading={setFavicon.isLoading}>Upload icon</Button>
            </Upload>
            <Button disabled={!logoLink || setFavicon.isLoading} onClick={() => setFavicon.mutate({ logoLink: null })}>
                Remove icon
            </Button>
        </Space>
    </Card>;
};
