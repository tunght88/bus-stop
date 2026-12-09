import { registerRootComponent } from 'expo';

// Nạp trước: đăng ký tác vụ nền của cảnh báo chuyến xe.
import './src/alerts';
import App from './App';

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(App);
