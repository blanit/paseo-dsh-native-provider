/** Minimal local type surface; Paseo supplies React and React Native at runtime. */
declare module "react" {
  export type ReactNode = any;
  export type ReactElement = any;
  export type ComponentType<P = {}> = (props: P) => any;
  export type FunctionComponent<P = {}> = ComponentType<P>;
  export type ForwardRefExoticComponent<P> = (props: P) => any;
  export type RefAttributes<T> = any;
  export type Ref<T> = any;
  export const Fragment: any;
  export function createElement(type: any, props?: any, ...children: any[]): any;
  export function useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void];
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
}
declare module "react-native" {
  export type StyleProp<T = unknown> = any;
  export type ViewStyle = any;
  export type TextProps = any;
  export type TextInputProps = any;
  export type ScrollViewProps = any;
  export type FlatListProps<T> = any;
  export class View {}
  export class ScrollView {}
  export class TextInput {}
  export class FlatList<T> {}
}
