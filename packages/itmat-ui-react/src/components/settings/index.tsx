import { FunctionComponent } from 'react';
import { Button, Card, Space, Typography, Upload, message } from 'antd';
import ImgCrop from 'antd-img-crop';
import { enumConfigType, ISystemConfig } from '@itmat-broker/itmat-types';
import { trpc } from '../../utils/trpc';
import LoadSpinner from '../reusable/loadSpinner';

const configInput = { configType: enumConfigType.SYSTEMCONFIG, key: null, useDefault: true };
const isSupportedImage = (file: File) =>
    ['image/png', 'image/jpeg'].includes(file.type) && file.size <= 10 * 1024 * 1024;

async function toFavicon(file: File) {
    const image = await createImageBitmap(file);
    try {
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 64;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Canvas unavailable.');
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL('image/png');
    } finally {
        image.close();
    }
}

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
        <Typography.Paragraph>Choose a PNG or JPEG up to 10 MB, then crop it to a square.</Typography.Paragraph>
        <Space>
            {logoLink && <img src={logoLink} alt='Current browser tab icon' width={32} height={32} />}
            <ImgCrop
                aspect={1}
                fillColor='transparent'
                showGrid
                showReset
                modalTitle='Crop browser tab icon'
                modalOk='Save icon'
                cropperProps={{
                    cropSize: { width: 192, height: 192 },
                    objectFit: 'cover',
                    style: {},
                    mediaProps: {},
                    cropperProps: {},
                    zoomSpeed: 1,
                    restrictPosition: true,
                    keyboardStep: 1
                }}
                beforeCrop={isSupportedImage}
            >
                <Upload
                    accept='image/png,image/jpeg'
                    showUploadList={false}
                    disabled={setFavicon.isLoading}
                    beforeUpload={async (file) => {
                        if (!isSupportedImage(file)) {
                            void message.error('Choose a PNG or JPEG image no larger than 10 MB.');
                            return false;
                        }
                        try {
                            setFavicon.mutate({ logoLink: await toFavicon(file) });
                        } catch {
                            void message.error('Could not process the image.');
                        }
                        return false;
                    }}
                >
                    <Button loading={setFavicon.isLoading}>Upload icon</Button>
                </Upload>
            </ImgCrop>
            <Button disabled={!logoLink || setFavicon.isLoading} onClick={() => setFavicon.mutate({ logoLink: null })}>
                Remove icon
            </Button>
        </Space>
    </Card>;
};
